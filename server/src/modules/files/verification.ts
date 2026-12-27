import { createHash } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { withTransaction } from "../../db/tx.js";
import { lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import { JobDeferredError, type JobEnvelopeForHandler, type JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { dbPool } from "../routeUtils/common.js";
import { detectMediaType, TextCheck, TYPE_SAMPLE_BYTES } from "./contentTypes.js";
import { enterLockRank } from "./locks.js";
import { fileObjectStore, ObjectMissingError, StoreUnavailableError, type FileObjectStore, type ObjectKey } from "./store/index.js";

export const INGEST_VERIFY_JOB = "file_ingest_verify";
const STORE_RETRY_MS = 60_000;

export interface ExaminedObject {
  sha256: string;
  mediaType: string;
}

/** Takes the bytes of a file in order and tells its hash and the type they show. */
export class ContentExaminer {
  private readonly hash = createHash("sha256");
  private readonly text = new TextCheck();
  private sample = Buffer.alloc(0);

  update(bytes: Uint8Array): void {
    this.hash.update(bytes);
    this.text.update(bytes);
    if (this.sample.length < TYPE_SAMPLE_BYTES) this.sample = Buffer.concat([this.sample, bytes.subarray(0, TYPE_SAMPLE_BYTES - this.sample.length)]);
  }

  async result(): Promise<ExaminedObject> {
    return { sha256: this.hash.digest("hex"), mediaType: await detectMediaType(this.sample, this.text.isText({ complete: true })) };
  }
}

/** Reads a whole object once. An empty one has no bytes to ask for. */
export async function examineObject(store: FileObjectStore, key: ObjectKey, size: number, signal?: AbortSignal): Promise<ExaminedObject> {
  const examiner = new ContentExaminer();
  for await (const chunk of size ? await store.openRange(key, 0, size - 1) as AsyncIterable<Buffer> : []) {
    signal?.throwIfAborted();
    examiner.update(chunk);
  }
  return examiner.result();
}

/**
 * Hashes a completely received ingest and detects its type, so that commit
 * needs no file IO. An unmounted store decides nothing: the job waits.
 */
export async function verifyIngest(config: ServerConfig, job: JobEnvelopeForHandler): Promise<{ state: string }> {
  const pool = dbPool(config), store = fileObjectStore(config), id = String(job.payload.ingest_id ?? "");
  const ingest = (await pool.query<{ object_key: string; bucket: ObjectKey["bucket"]; received_bytes: string }>(
    "SELECT object_key, bucket, received_bytes FROM file_ingests WHERE id = $1 AND space_id = $2 AND state = 'verifying'", [id, job.space_id],
  )).rows[0];
  if (!ingest) return { state: "skipped" };
  const size = Number(ingest.received_bytes), key: ObjectKey = { bucket: ingest.bucket, key: ingest.object_key };
  let found: ExaminedObject | null = null;
  try {
    if ((await store.stat(key))?.size === size) found = await examineObject(store, key, size);
  } catch (error) {
    if (error instanceof StoreUnavailableError) throw new JobDeferredError(error.message, STORE_RETRY_MS);
    // The last attempt ends the upload, so the person can start again.
    if (!(error instanceof ObjectMissingError) && job.attempts < job.max_attempts) throw error;
  }
  return withTransaction(pool, async (tx) => {
    enterLockRank(tx, "job");
    await lockCurrentJobClaim(tx, job);
    enterLockRank(tx, "ingest");
    const settled = await tx.query<{ state: string }>(
      `UPDATE file_ingests
          SET state = CASE WHEN $3::text IS NULL THEN 'failed' ELSE 'received' END,
              failure_code = CASE WHEN $3::text IS NULL THEN 'file_verification_failed' END,
              reserved_bytes = CASE WHEN $3::text IS NULL THEN 0 ELSE reserved_bytes END,
              sha256 = $3, media_type = $4, updated_at = now()
        WHERE id = $1 AND space_id = $2 AND state = 'verifying'
        RETURNING state`,
      [id, job.space_id, found?.sha256 ?? null, found?.mediaType ?? null],
    );
    return { state: settled.rows[0]?.state ?? "skipped" };
  });
}

export function registerFileVerificationJob(registry: JobHandlerRegistry, config: ServerConfig): void {
  registry.register(INGEST_VERIFY_JOB, (job) => verifyIngest(config, job));
}
