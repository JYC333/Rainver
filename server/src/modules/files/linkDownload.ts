import { randomUUID } from "node:crypto";
import type { FileUseRef } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { INSTANCE_UPDATE_PENDING, instanceUpdatePending } from "../deployment/drainAdmission.js";
import { JobEffectLeaseLost, lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import { JobClaimLostError, JobDeferredError, JobRetryError, type JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { dbPool, HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { admitToDisk, admitToQuota, ensureBucket, InstanceStorageFullError, lockStorageAccount, storageUsage } from "./admission.js";
import { UPLOAD_IDLE_SQL } from "./ingests.js";
import { enterLockRank } from "./locks.js";
import { fileObjectStore, StoreFullError, StoreUnavailableError, type FileBucket } from "./store/index.js";
import { fileUseSites } from "./useSites.js";
import { ContentExaminer, type ExaminedObject } from "./verification.js";

/*
 * Receives a file in a job of its own: one that a site fetches from an address,
 * one that a person imports (`imports.ts`) or copies from another Space (`copies.ts`). The caller says
 * where the bytes come from and what they must be; this side
 * reserves room before it writes, holds the ingest's lease while bytes arrive,
 * bounds a slow sender and tells the site how it ended. No database connection
 * is held in between.
 */

export const LINK_DOWNLOAD_JOB = "file_link_download";
/** Lanes of their own, so that slow senders keep nothing else waiting. */
export const LINK_DOWNLOAD_LANES = 2;

const MIB = 1024 * 1024;
const LEASE_SECONDS = 60;
const RESERVE_STEP_BYTES = 16 * MIB;
const STORE_RETRY_MS = 60_000;
const RETRY_MS = 30_000;

export const LINK_TIMING = {
  /** How often the lease is confirmed and the bounds are looked at. */
  tickMs: 10_000,
  /** The longest wait for the next byte. */
  silentMs: 60_000,
  /** At least `windowBytes` must arrive in every `windowMs`. */
  windowMs: 5 * 60_000,
  windowBytes: 8 * MIB,
  totalMs: 2 * 60 * 60_000,
  /** Without a confirmed lease for this long the writer gives up, well before another may take over. */
  unconfirmedMs: 45_000,
  updateAskMs: 30_000,
  /** How long a download waits for the person's other one. */
  busyMs: 15_000,
};

/** The address does not give the file that was asked for; another attempt is not made. */
export class LinkRefusedError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "LinkRefusedError";
  }
}

class LeaseLostError extends Error {}

export interface LinkToFetch {
  id: string;
  spaceId: string;
  /** The object that will show the file. Its site hears how the download ended. */
  use: FileUseRef;
  chargedUserId: string | null;
  fileName: string;
  address: string;
  /** What the site needs again when the bytes are there. */
  intent: Record<string, unknown>;
}

/** Makes the storage of links ready, in a transaction of its own before `beginLink`: storage that rows name must not be new. */
export const prepareLinkStorage = (db: Queryable, config: ServerConfig): Promise<void> =>
  withQueryableTransaction(db, (tx) => ensureBucket(tx, fileObjectStore(config), "files"));

/** Records a link to download and queues its job. Nothing is reserved until the address says how much there is. */
export async function beginLink(tx: Queryable, link: LinkToFetch): Promise<void> {
  await new PgJobQueueRepository(tx).enqueue({
    job_type: LINK_DOWNLOAD_JOB, space_id: link.spaceId, user_id: link.chargedUserId, payload: { ingest_id: link.id },
  });
  enterLockRank(tx, "ingest");
  await tx.query(
    `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, reserved_bytes, received_bytes, object_key, state,
                               intent_json, origin_uri, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'link', $4, 0, 0, $5, 'receiving', $6::jsonb, $7, now() + ${UPLOAD_IDLE_SQL}, now(), now())`,
    [link.id, link.spaceId, link.chargedUserId, link.fileName, `${link.spaceId}/${randomUUID()}`,
      JSON.stringify({ ...link.intent, use: link.use }), link.address]);
}

export interface LinkIngest {
  state: "arriving" | "received" | "committed" | "failed" | "cancelled" | "expired";
  failureCode: string | null;
  intent: Record<string, unknown>;
}

/** Where a link's download stands. */
export async function findLink(db: Queryable, spaceId: string, ingestId: string): Promise<LinkIngest | null> {
  const row = (await db.query<{ state: string; failure_code: string | null; intent_json: Record<string, unknown>; open: boolean; due: boolean }>(
    `SELECT state, failure_code, intent_json, state IN ('receiving', 'verifying', 'received') AS open, expires_at <= now() AS due
       FROM file_ingests WHERE id = $1 AND space_id = $2 AND kind = 'link'`, [ingestId, spaceId])).rows[0];
  if (!row) return null;
  const state = row.open && row.due ? "expired" : row.state === "receiving" || row.state === "verifying" ? "arriving" : row.state as LinkIngest["state"];
  return { state, failureCode: row.failure_code, intent: row.intent_json };
}

/** SQL: whether the link ingest named by `id` is still on its way. Work that waits for it is not worth looking at before. */
export const linkArrivingSql = (id: string): string =>
  `EXISTS (SELECT 1 FROM file_ingests WHERE file_ingests.id = ${id} AND file_ingests.state IN ('receiving', 'verifying') AND file_ingests.expires_at > now())`;

export interface LinkSink {
  /** The size the sender announced. A hint: what arrives decides. */
  expect(bytes: number): Promise<void>;
  /** Resolves when the next chunk may be read. */
  chunk(bytes: Uint8Array): Promise<void>;
}

/** Fetches the address into the sink and stops at `signal`. `finalUrl` is where the bytes came from. */
export type LinkFetch = (link: { address: string; intent: Record<string, unknown> }, sink: LinkSink, signal: AbortSignal) => Promise<{ finalUrl: string }>;

interface Held {
  id: string;
  kind: "link" | "copy" | "run_output";
  lease: string;
  key: { bucket: FileBucket; key: string };
  userId: string | null;
  /** What the row reserves now; `reserve` alone raises it. */
  reserved: number;
  address: string;
  intent: Record<string, unknown>;
}

/** Downloads whose object this process has open. Held until the file handle is closed, whatever became of the lease. */
const writing = new Set<string>();

/** Takes the ingest for this attempt, which starts at the first byte and keeps the key and the reservation. */
async function take(pool: Pool, spaceId: string, id: string): Promise<Held | "ended" | "busy"> {
  const lease = randomUUID();
  return withTransaction(pool, async (tx) => {
    const { rows: [found] } = await tx.query<{ user_id: string | null; kind: Held["kind"] }>(
      "SELECT user_id, kind FROM file_ingests WHERE id = $1 AND space_id = $2 AND kind <> 'upload'", [id, spaceId]);
    if (!found) return "ended";
    // Two downloads of one person meet here, so only one of them starts.
    if (found.user_id) {
      enterLockRank(tx, "account");
      await lockStorageAccount(tx, found.user_id);
    }
    enterLockRank(tx, "ingest");
    const { rows: [row] } = await tx.query<{
      object_key: string; bucket: FileBucket; reserved_bytes: string; origin_uri: string | null; intent_json: Record<string, unknown>; open: boolean; busy: boolean;
    }>(
      `SELECT object_key, bucket, reserved_bytes, origin_uri, intent_json, state = 'receiving' AND expires_at > now() AS open,
              (writer_lease_id IS NOT NULL AND writer_lease_expires_at > now())
              OR EXISTS (SELECT 1 FROM file_ingests other WHERE other.user_id = file_ingests.user_id AND other.kind <> 'upload' AND other.id <> file_ingests.id
                           AND other.state = 'receiving' AND other.writer_lease_id IS NOT NULL AND other.writer_lease_expires_at > now()) AS busy
         FROM file_ingests WHERE id = $1 FOR UPDATE`, [id]);
    if (!row?.open) return "ended";
    const waits = row.busy || writing.has(id);
    await tx.query(
      `UPDATE file_ingests SET expires_at = now() + ${UPLOAD_IDLE_SQL}, updated_at = now()${waits ? "" :
        `, received_bytes = 0, writer_lease_id = $2, writer_lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS})`} WHERE id = $1`,
      waits ? [id] : [id, lease]);
    if (waits) return "busy";
    return {
      id, kind: found.kind, lease, key: { bucket: row.bucket, key: row.object_key }, userId: found.user_id, reserved: Number(row.reserved_bytes),
      address: row.origin_uri ?? "", intent: row.intent_json,
    };
  });
}

/** Raises the reservation by up to `wanted` bytes, by at least `needed`. */
async function reserve(config: ServerConfig, pool: Pool, held: Held, received: number, needed: number, wanted: number): Promise<void> {
  held.reserved = await withTransaction(pool, async (tx) => {
    let bytes = wanted;
    if (held.userId) {
      enterLockRank(tx, "account");
      await lockStorageAccount(tx, held.userId);
      const usage = await storageUsage(tx, config, held.userId);
      bytes = Math.max(needed, Math.min(wanted, usage.quotaBytes - usage.usedBytes - usage.reservedBytes));
      await admitToQuota(tx, config, held.userId, bytes, { counted: "target" in held.intent || held.reserved > 0 });
    }
    await admitToDisk(tx, fileObjectStore(config), bytes, held.key.bucket);
    enterLockRank(tx, "ingest");
    const row = (await tx.query<{ reserved_bytes: string }>(
      `UPDATE file_ingests SET reserved_bytes = reserved_bytes + $3, received_bytes = $4, updated_at = now()
        WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now() RETURNING reserved_bytes`,
      [held.id, held.lease, bytes, received])).rows[0];
    if (!row) throw new LeaseLostError();
    return Number(row.reserved_bytes);
  });
}

/** Ends the ingest under the job's claim and the lease, and tells its site in the same transaction. */
async function settle(pool: Pool, job: JobEnvelopeForHandler, held: Held, end: { size: number; found: ExaminedObject; finalUrl: string } | { failure: string }): Promise<void> {
  await withTransaction(pool, async (tx) => {
    enterLockRank(tx, "job");
    await lockCurrentJobClaim(tx, job);
    enterLockRank(tx, "ingest");
    const received = "found" in end;
    const { rowCount } = await tx.query(
      `UPDATE file_ingests
          SET state = $3, received_bytes = $4, reserved_bytes = $4, sha256 = $5, media_type = $6, failure_code = $7,
              intent_json = intent_json || $8::jsonb, writer_lease_id = NULL, writer_lease_expires_at = NULL, updated_at = now()
        WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now()`,
      [held.id, held.lease, received ? "received" : "failed", received ? end.size : 0, received ? end.found.sha256 : null,
        received ? end.found.mediaType : null, received ? null : end.failure, JSON.stringify(received ? { final_url: end.finalUrl } : {})]);
    if (!rowCount) throw new LeaseLostError();
    // A copy or an import has no use yet, and nobody waits for it but its own job.
    const use = held.intent.use as FileUseRef | undefined;
    if (use) await fileUseSites.find(use.kind)?.ingestSettled?.(tx, {
      ingestId: held.id, spaceId: job.space_id, userId: held.userId, use, state: received ? "received" : "failed", intent: held.intent,
    });
  });
}

const releaseLease = (pool: Pool, held: Held) => pool.query(
  "UPDATE file_ingests SET writer_lease_id = NULL, writer_lease_expires_at = NULL WHERE id = $1 AND writer_lease_id = $2", [held.id, held.lease],
).catch((error: unknown) => console.warn(`[files] download lease not released: ingest=${held.id} ${error instanceof Error ? error.message : String(error)}`));

/** Why a download ends for good, or null when another attempt may succeed. */
function finalFailure(error: unknown, job: JobEnvelopeForHandler, kind: Held["kind"]): string | null {
  if (error instanceof LinkRefusedError) return error.code;
  if (error instanceof StoreFullError || error instanceof InstanceStorageFullError) return "instance_storage_full";
  const code = error instanceof HttpError ? (error.responseBody as { code?: unknown } | undefined)?.code : undefined;
  if (code === "storage_quota_exceeded" || code === "file_too_many_uploads") return code;
  return job.attempts < job.max_attempts ? null : kind === "link" ? "link_unavailable" : kind === "copy" ? "copy_failed" : "import_failed";
}

/** One attempt at a link. Ending it early for the worker, an update or a lost claim leaves the ingest for the next one. */
export async function receiveLink(
  config: ServerConfig, job: JobEnvelopeForHandler, signal: AbortSignal, fetchLink: LinkFetch, timing: typeof LINK_TIMING = LINK_TIMING,
): Promise<{ state: string; failure_code?: string }> {
  const pool = dbPool(config);
  signal.throwIfAborted();
  if (await instanceUpdatePending(config)) throw new JobDeferredError(INSTANCE_UPDATE_PENDING, RETRY_MS);
  const held = await take(pool, job.space_id, String(job.payload.ingest_id ?? ""));
  if (held === "ended") return { state: "skipped" };
  if (held === "busy") throw new JobDeferredError("link_download_waiting", timing.busyMs);
  writing.add(held.id);
  let outcome: { size: number; found: ExaminedObject; finalUrl: string } | { error: unknown };
  try {
    outcome = await stream(config, pool, held, signal, fetchLink, timing).catch((error: unknown) => ({ error }));
  } finally {
    writing.delete(held.id);
  }
  try {
    if (!("error" in outcome)) {
      await settle(pool, job, held, outcome);
      return { state: "received" };
    }
    throw outcome.error;
  } catch (error) {
    // Whoever owns the job now also owns the ingest.
    if (error instanceof JobClaimLostError || error instanceof JobEffectLeaseLost) throw error;
    if (error instanceof LeaseLostError) throw new JobDeferredError("link_download_waiting", timing.busyMs);
    if (error instanceof JobDeferredError || error instanceof StoreUnavailableError) {
      await releaseLease(pool, held);
      throw error instanceof JobDeferredError ? error : new JobDeferredError(error.message, STORE_RETRY_MS);
    }
    const failure = finalFailure(error, job, held.kind);
    if (!failure) {
      await releaseLease(pool, held);
      throw new JobRetryError(error instanceof Error ? error.message : String(error), RETRY_MS, { cause: error });
    }
    // What arrived goes with the next `removeEndedIngests`.
    await settle(pool, job, held, { failure });
    return { state: "failed", failure_code: failure };
  }
}

/** Fetches and stores the bytes. Rejects with the first reason to stop, after the object is closed. */
async function stream(
  config: ServerConfig, pool: Pool, held: Held, signal: AbortSignal, fetchLink: LinkFetch, timing: typeof LINK_TIMING,
): Promise<{ size: number; found: ExaminedObject; finalUrl: string }> {
  const stop = new AbortController(), wanted = AbortSignal.any([signal, stop.signal]);
  const passage = new TransformStream<Uint8Array, Uint8Array>(), writer = passage.writable.getWriter();
  const examiner = new ContentExaminer(), startedAt = performance.now();
  let received = 0;
  let waitingSince: number | null = startedAt, confirmedAt = startedAt, askedAt = startedAt;
  const samples = [{ at: startedAt, received: 0 }];

  const look = async () => {
    const now = performance.now();
    if (waitingSince !== null && now - waitingSince > timing.silentMs) throw new Error("The sender stopped sending");
    if (now - startedAt > timing.totalMs) throw new LinkRefusedError("link_too_slow");
    // The newest sample that is a whole window old says what arrived since.
    while (samples.length > 1 && now - samples[1]!.at >= timing.windowMs) samples.shift();
    if (now - samples[0]!.at >= timing.windowMs && received - samples[0]!.received < timing.windowBytes) throw new LinkRefusedError("link_too_slow");
    samples.push({ at: now, received });
    try {
      const { rowCount } = await pool.query(
        `UPDATE file_ingests SET writer_lease_expires_at = now() + make_interval(secs => ${LEASE_SECONDS}), received_bytes = $3,
                expires_at = now() + ${UPLOAD_IDLE_SQL}, updated_at = now()
          WHERE id = $1 AND writer_lease_id = $2 AND state = 'receiving' AND expires_at > now()`, [held.id, held.lease, received]);
      if (!rowCount) throw new LeaseLostError();
      confirmedAt = now;
      if (now - askedAt >= timing.updateAskMs) {
        askedAt = now;
        if (await instanceUpdatePending(config)) throw new JobDeferredError(INSTANCE_UPDATE_PENDING, RETRY_MS);
      }
    } catch (error) {
      // A passing database fault ends nothing while the lease still holds.
      if (error instanceof LeaseLostError || error instanceof JobDeferredError || performance.now() - confirmedAt > timing.unconfirmedMs) throw error;
    }
  };
  let looking: Promise<void> | null = null;
  const timer = setInterval(() => {
    looking ??= look().catch((error: unknown) => stop.abort(error)).finally(() => { looking = null; });
  }, timing.tickMs);
  let interrupt!: () => void;
  const stopped = new Promise<never>((_resolve, reject) => {
    interrupt = () => {
      reject(wanted.reason);
      void writer.abort(wanted.reason).catch(() => undefined);
    };
  });
  stopped.catch(() => undefined);
  wanted.addEventListener("abort", interrupt, { once: true });
  if (wanted.aborted) interrupt();

  const arriving = async function* () {
    // Left open when the storing side fails: `stop` then ends the sender with that reason.
    for await (const chunk of passage.readable.values({ preventCancel: true })) {
      const needed = received + chunk.byteLength - held.reserved;
      if (needed > 0) await reserve(config, pool, held, received, needed, Math.max(needed, RESERVE_STEP_BYTES));
      examiner.update(chunk);
      yield chunk;
      received += chunk.byteLength;
    }
  };
  const sink: LinkSink = {
    async expect(bytes) {
      if (bytes > held.reserved) await reserve(config, pool, held, received, bytes - held.reserved, bytes - held.reserved);
      await pool.query("UPDATE file_ingests SET declared_bytes = $3 WHERE id = $1 AND writer_lease_id = $2", [held.id, held.lease, bytes]);
    },
    async chunk(bytes) {
      waitingSince = null;
      // Aborting the passage waits for a chunk nobody takes any more; the sender must not.
      await Promise.race([writer.write(bytes), stopped]);
      waitingSince = performance.now();
    },
  };
  try {
    // Whichever side fails first ends the other, and its reason is the one reported.
    const ending = <T>(work: Promise<T>) => work.catch((error: unknown) => { stop.abort(error); throw error; });
    const [stored, fetched] = await Promise.allSettled([
      ending(fileObjectStore(config).append(held.key, 0, arriving(), Number.MAX_SAFE_INTEGER)),
      ending(fetchLink({ address: held.address, intent: held.intent }, sink, wanted).then(async (answer) => {
        waitingSince = null;
        await Promise.race([writer.close(), stopped]);
        return answer;
      })),
    ]);
    if (wanted.aborted) throw wanted.reason;
    if (stored.status === "rejected") throw stored.reason;
    if (fetched.status === "rejected") throw fetched.reason;
    return { size: stored.value, found: await examiner.result(), finalUrl: fetched.value.finalUrl };
  } finally {
    clearInterval(timer);
    wanted.removeEventListener("abort", interrupt);
    await looking;
  }
}
