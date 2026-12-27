import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import { withTransaction } from "../../db/tx.js";
import { enqueueContentVerification } from "./contentVerification.js";
import { requestMissingCovers } from "./covers.js";
import { enterLockRank } from "./locks.js";
import { namedByArtifactSql } from "./purge.js";
import { bucketsNow } from "./removals.js";
import { fileObjectStore, ObjectMissingError, StoreUnavailableError, type FileBucket, type FileObjectStore } from "./store/index.js";
import { examineObject } from "./verification.js";

/*
 * Reads stored contents again, the longest unread first, and records which are
 * lost or damaged and which came back. Only an absent object, a wrong size and
 * a wrong hash are findings; any other error decides nothing.
 */

export const SCRUB_LIMITS = {
  /** Bytes hashed in one pass. A larger object is read when it comes first. */
  bytes: 1024 * 1024 * 1024,
  /** Contents looked at in one pass. */
  copies: 1_000,
  /**
   * More lost copies than this in one pass look like a fault of the storage: nothing is recorded, and the administrator
   * hears of it. Of missing covers, which can be drawn again, no more than this are asked for in one pass.
   */
  losses: 10,
};
/** A good copy is read again after a week, a lost or damaged one is looked for every day. */
const DUE_SQL = "(l.checked_at IS NULL OR l.checked_at < now() - CASE WHEN l.state = 'available' THEN interval '7 days' ELSE interval '1 day' END)";

interface Copy {
  id: string;
  blob_id: string;
  bucket: FileBucket;
  object_key: string;
  state: "available" | "missing" | "damaged";
  sha256: string | null;
  byte_size: string | null;
  verified: boolean;
}

export interface Scrub {
  checked: number;
  /** Copies found lost or damaged. When `stopped`, none was recorded. */
  losses: number;
  stopped: boolean;
  /** Copies that are good again. */
  returned: number;
  /** Whether more covers are missing than one pass asks for again. Null when none was looked at. */
  manyCoversLost: boolean | null;
  failures: unknown[];
}

/** What the object is now. A copy from before files that nothing has hashed is good again as soon as it is back; its verification then reads it. */
async function examine(store: FileObjectStore, copy: Copy): Promise<{ state: Copy["state"]; read: number }> {
  const key = { bucket: copy.bucket, key: copy.object_key }, size = (await store.stat(key))?.size;
  if (size === undefined) return { state: "missing", read: 0 };
  if (copy.byte_size !== null && size !== Number(copy.byte_size)) return { state: "damaged", read: 0 };
  if (copy.sha256 === null) return { state: copy.state === "missing" ? "available" : copy.state, read: 0 };
  try {
    return { state: (await examineObject(store, key, size)).sha256 === copy.sha256 ? "available" : "damaged", read: size };
  } catch (error) {
    if (error instanceof ObjectMissingError) return { state: "missing", read: 0 };
    throw error;
  }
}

export async function scrubContents(config: ServerConfig, pool: Pool, limits = SCRUB_LIMITS): Promise<Scrub> {
  const { ready } = await bucketsNow(config, pool), store = fileObjectStore(config);
  const result: Scrub = { checked: 0, losses: 0, stopped: false, returned: 0, manyCoversLost: null, failures: [] };
  const { rows } = await pool.query<Copy>(
    `SELECT l.id, l.blob_id, l.bucket, l.object_key, l.state, b.sha256, b.byte_size, b.verified_at IS NOT NULL AS verified
       FROM file_blob_locations l JOIN file_blobs b ON b.id = l.blob_id
      WHERE l.state <> 'deleting' AND l.bucket = ANY($1::text[]) AND ${DUE_SQL} AND (b.verified_at IS NOT NULL OR l.state <> 'available')
      ORDER BY l.checked_at NULLS FIRST, l.id LIMIT ${limits.copies}`, [ready]);
  const record = (copy: Copy, state: Copy["state"]) => withTransaction(pool, async (tx) => {
    enterLockRank(tx, "blob");
    await tx.query("SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE", [copy.blob_id]);
    const unread = state === "available" && !copy.verified;
    return (await tx.query(
      `UPDATE file_blob_locations SET state = $3, checked_at = ${unread ? "NULL" : "now()"} WHERE id = $1 AND blob_id = $4 AND state = $2`,
      [copy.id, copy.state, state, copy.blob_id])).rowCount ?? 0;
  });
  const lost: { copy: Copy; state: Copy["state"] }[] = [];
  let read = 0, unverified = false;
  for (const copy of rows) {
    if (read > 0 && read + Number(copy.byte_size ?? 0) > limits.bytes) break;
    try {
      const found = await examine(store, copy);
      read += found.read;
      result.checked += 1;
      if (copy.state === "available" && found.state !== "available") {
        lost.push({ copy, state: found.state });
        if (lost.length > limits.losses) break;
        continue;
      }
      const recorded = await record(copy, found.state);
      if (copy.state !== "available" && found.state === "available" && recorded) {
        result.returned += 1;
        unverified ||= !copy.verified;
      }
    } catch (error) {
      if (error instanceof StoreUnavailableError) return result;
      result.failures.push(error);
    }
  }
  result.losses = lost.length;
  result.stopped = lost.length > limits.losses;
  // Storage that went away while it was read makes everything look lost.
  const mounted = (await bucketsNow(config, pool)).ready;
  if (unverified) await enqueueContentVerification(pool);
  if (result.stopped) return result;
  for (const { copy, state } of lost) if (mounted.includes(copy.bucket)) await record(copy, state);
  await dropDamaged(pool);
  if (mounted.includes("files")) {
    result.manyCoversLost = await checkCovers(pool, store, limits);
    await requestMissingCovers(pool);
  }
  return result;
}

/** A damaged copy goes once a good one stands beside it, except where an Artifact finds it by its path. */
const SURPLUS_SQL = `l.state = 'damaged' AND NOT (l.bucket = 'artifacts' AND ${namedByArtifactSql("l.object_key")})
        AND EXISTS (SELECT 1 FROM file_blob_locations good WHERE good.blob_id = l.blob_id AND good.state = 'available')`;

async function dropDamaged(pool: Pool): Promise<void> {
  const { rows } = await pool.query<{ blob_id: string }>(
    `SELECT DISTINCT l.blob_id FROM file_blob_locations l WHERE ${SURPLUS_SQL} ORDER BY l.blob_id LIMIT 1000`);
  for (const { blob_id } of rows) {
    await withTransaction(pool, async (tx) => {
      enterLockRank(tx, "blob");
      await tx.query("SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE", [blob_id]);
      await tx.query(`UPDATE file_blob_locations l SET state = 'deleting', delete_after = now() WHERE l.blob_id = $1 AND ${SURPLUS_SQL}`, [blob_id]);
    });
  }
}

/** A cover whose picture is gone is asked for again; the attempt that draws it names a new key. True when more are gone than one pass asks for; those stay due. */
async function checkCovers(pool: Pool, store: FileObjectStore, limits: typeof SCRUB_LIMITS): Promise<boolean> {
  const { rows } = await pool.query<{ id: string; object_key: string }>(
    `SELECT id, object_key FROM file_derivatives WHERE state = 'ready' AND object_key IS NOT NULL
        AND (checked_at IS NULL OR checked_at < now() - interval '7 days') ORDER BY checked_at NULLS FIRST, id LIMIT ${limits.copies}`);
  let gone = 0;
  for (const cover of rows) {
    const there = await store.stat({ bucket: "files", key: cover.object_key });
    if (!there && ++gone > limits.losses) return true;
    await pool.query(
      `UPDATE file_derivatives SET checked_at = now()${there ? "" : ", state = 'pending', object_key = NULL"} WHERE id = $1 AND state = 'ready' AND object_key = $2`,
      [cover.id, cover.object_key]);
  }
  return false;
}
