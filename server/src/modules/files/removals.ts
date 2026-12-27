import { resolve } from "node:path";
import type { ServerConfig } from "../../config.js";
import { withTransaction } from "../../db/tx.js";
import type { Pool } from "../../db/pool.js";
import { acquireBackupLock, BackupInProgressError, prepareBackupRoot } from "../backups/lock.js";
import type { Queryable } from "../routeUtils/common.js";
import type { FileUseRef } from "@rainver/protocol";
import { bucketState } from "./admission.js";
import { enterLockRank } from "./locks.js";
import { namedByArtifactSql, purgeFiles, releaseContents } from "./purge.js";
import { fileObjectStore, type FileBucket, type ObjectKey } from "./store/index.js";
import { fileUseSites } from "./useSites.js";

/*
 * What the scheduler ends and removes: uploads and downloads that ran out of
 * time, files whose days in the recycle bin are over, and objects nothing
 * needs any more. Each pass is bounded and may be cut off anywhere: a row
 * names its object until the object is gone, so the next pass goes on.
 * Nothing else removes an object (`boundaries.test.ts`), and here only a
 * `RemovalTurn` does, one process at a time.
 */

const BUCKETS: readonly FileBucket[] = ["files", "artifacts"];
const BATCH = 100;
const EXPIRE_LIMIT = 1_000;
const PURGE_LIMIT = 200;
/** A file whose purge failed waits this long, so that it holds up no other. */
const PURGE_RETRY_SQL = "interval '1 hour'";
/** How long removals may keep a backup waiting. */
const REMOVAL_TURN_MS = 30_000;

/** An object younger than this may belong to something that is not recorded yet. */
const UNNAMED_AGE_MS = 48 * 60 * 60 * 1000;
/** More unnamed objects than this, or than a tenth of the bucket, look like a database restored without its files. */
const UNNAMED_LIMIT = 100;

/** Buckets that hold objects and are mounted, and those that should be and are not. */
export async function bucketsNow(config: ServerConfig, db: Queryable): Promise<{ ready: FileBucket[]; missing: FileBucket[] }> {
  const store = fileObjectStore(config), ready: FileBucket[] = [], missing: FileBucket[] = [];
  for (const bucket of BUCKETS) {
    const state = await bucketState(db, store, bucket);
    if (state !== "new") (state === "ready" ? ready : missing).push(bucket);
  }
  return { ready, missing };
}

interface RemovalTurn {
  timeLeft(): boolean;
  /**
   * Removes one object. False, and the turn is over, when the lock is no longer
   * this process's because its file was removed or replaced: a backup may be
   * copying the object now.
   */
  remove(key: ObjectKey): Promise<boolean>;
}

/** Removes objects while no backup copies them, for one turn. Does nothing while a backup is running: the turn comes later. */
async function removing(config: ServerConfig, work: (turn: RemovalTurn) => Promise<void>): Promise<void> {
  const backupRoot = resolve(config.backupRoot);
  await prepareBackupRoot(backupRoot);
  const lock = await acquireBackupLock(backupRoot, "file_removal").catch((error: unknown) => {
    if (error instanceof BackupInProgressError) return null;
    throw error;
  });
  if (!lock) return;
  let until = performance.now() + REMOVAL_TURN_MS;
  try {
    await work({
      timeLeft: () => performance.now() < until,
      async remove(key) {
        if (!await lock.isHeld()) {
          until = 0;
          return false;
        }
        await fileObjectStore(config).remove(key);
        return true;
      },
    });
  } finally {
    await lock.release();
  }
}

/** Ends uploads and downloads nothing has arrived for in time, gives their reservations back and tells the site that waits for one. */
export async function expireIngests(pool: Pool): Promise<{ expired: number; failures: unknown[] }> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM file_ingests WHERE state IN ('receiving', 'verifying', 'received') AND expires_at <= now()
      ORDER BY expires_at, id LIMIT ${EXPIRE_LIMIT}`);
  const failures: unknown[] = [];
  let expired = 0;
  for (const { id } of rows) {
    try {
      expired += await withTransaction(pool, async (tx) => {
        enterLockRank(tx, "ingest");
        // The lease stays: until it runs out, its writer may still have the object open.
        const ingest = (await tx.query<{ space_id: string; user_id: string | null; intent_json: Record<string, unknown> }>(
          `UPDATE file_ingests SET state = 'expired', reserved_bytes = 0, updated_at = now()
            WHERE id = $1 AND state IN ('receiving', 'verifying', 'received') AND expires_at <= now()
            RETURNING space_id, user_id, intent_json`, [id])).rows[0];
        const use = ingest?.intent_json.use as FileUseRef | undefined;
        if (ingest && use) await fileUseSites.find(use.kind)?.ingestSettled?.(tx, {
          ingestId: id, spaceId: ingest.space_id, userId: ingest.user_id, use, state: "expired", intent: ingest.intent_json,
        });
        return ingest ? 1 : 0;
      });
    } catch (error) {
      failures.push(error);
    }
  }
  return { expired, failures };
}

/** Removes the objects of uploads and downloads that ended without a place. */
export async function removeEndedIngests(config: ServerConfig, pool: Pool): Promise<{ removed: number; failures: unknown[] }> {
  const { ready } = await bucketsNow(config, pool), failures: unknown[] = [];
  const next = async (after: { at: string; id: string } | null) => (await pool.query<{ id: string; bucket: FileBucket; object_key: string; at: string }>(
    `SELECT id, bucket, object_key, updated_at::text AS at FROM file_ingests
      WHERE object_key IS NOT NULL AND state IN ('cancelled', 'failed', 'expired') AND bucket = ANY($1::text[])
        AND (writer_lease_expires_at IS NULL OR writer_lease_expires_at <= now())
        AND NOT (bucket = 'artifacts' AND ${namedByArtifactSql("file_ingests.object_key")})
        AND ($2::timestamptz IS NULL OR (updated_at, id) > ($2::timestamptz, $3::varchar))
      ORDER BY updated_at, id LIMIT ${BATCH}`, [ready, after?.at ?? null, after?.id ?? null])).rows;
  let removed = 0, rows = await next(null);
  if (!rows.length) return { removed, failures };
  await removing(config, async (turn) => {
    while (rows.length) {
      for (const row of rows) {
        if (!turn.timeLeft()) return;
        try {
          if (!await turn.remove({ bucket: row.bucket, key: row.object_key })) return;
          removed += (await pool.query(
            "UPDATE file_ingests SET object_key = NULL WHERE id = $1 AND object_key = $2 AND state IN ('cancelled', 'failed', 'expired')", [row.id, row.object_key])).rowCount ?? 0;
        } catch (error) {
          failures.push(error);
        }
      }
      rows = await next(rows.at(-1)!);
    }
  });
  return { removed, failures };
}

/** Purges files whose days in the recycle bin are over, each on its own. One that fails is tried again later. */
export async function purgeDueFiles(pool: Pool): Promise<{ purged: number; failures: unknown[] }> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM files WHERE trashed_at IS NOT NULL AND purged_at IS NULL AND purge_after <= now() ORDER BY purge_after, id LIMIT ${PURGE_LIMIT}`);
  const failures: unknown[] = [];
  let purged = 0;
  for (const { id } of rows) {
    try {
      purged += await withTransaction(pool, (tx) => purgeFiles(tx, [id], { due: true }));
    } catch (error) {
      failures.push(error);
      await pool.query(`UPDATE files SET purge_after = now() + ${PURGE_RETRY_SQL} WHERE id = $1 AND purged_at IS NULL AND purge_after <= now()`, [id])
        .catch((failed: unknown) => failures.push(failed));
    }
  }
  return { purged, failures };
}

/** Gives up what contents without any version still hold, and deletes those of them that hold nothing. */
export async function releaseUnusedContents(pool: Pool): Promise<number> {
  let released = 0;
  for (let last = ""; ;) {
    const ids = (await pool.query<{ id: string }>(
      `SELECT b.id FROM file_blobs b
        WHERE b.id > $1 AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.blob_id = b.id)
          AND NOT EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'deleting')
        ORDER BY b.id LIMIT ${BATCH}`, [last])).rows.map((row) => row.id);
    if (!ids.length) return released;
    last = ids.at(-1)!;
    released += await withTransaction(pool, async (tx) => {
      enterLockRank(tx, "blob");
      await tx.query("SELECT id FROM file_blobs WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE", [ids]);
      const objects = await releaseContents(tx, ids);
      await deleteEmptyContents(tx, ids);
      return objects;
    });
  }
}

/** The contents are locked. */
const deleteEmptyContents = (tx: Queryable, blobIds: readonly string[]) => tx.query(
  `DELETE FROM file_blobs b WHERE b.id = ANY($1::varchar[])
      AND NOT EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id) AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.blob_id = b.id)`,
  [blobIds]);

interface DueLocation {
  id: string;
  blob_id: string;
  bucket: FileBucket;
  object_key: string;
  due: string;
}

/**
 * Removes one object whose time has come. The content is locked before and
 * after, never while the object goes. A content that is still used keeps its
 * last copy: when none of the copies that made this one surplus is there any
 * more, it takes their place. So does an object that an Artifact names by its
 * path after all. Only here does a copy come back, because only here, one
 * process at a time, are copies removed. While nobody knows how large a used
 * content is, nothing tells a whole copy from a cut one, and none of it goes.
 */
async function removeLocation(config: ServerConfig, pool: Pool, turn: RemovalTurn, due: DueLocation): Promise<"removed" | "kept" | "changed"> {
  const store = fileObjectStore(config);
  const { rows: others } = await pool.query<{ id: string; bucket: FileBucket; object_key: string; byte_size: string | null }>(
    `SELECT l.id, l.bucket, l.object_key, b.byte_size FROM file_blob_locations l JOIN file_blobs b ON b.id = l.blob_id
      WHERE l.blob_id = $1 AND l.state = 'available'`, [due.blob_id]);
  const standing: string[] = [], lost: { id: string; state: "missing" | "damaged" }[] = [];
  for (const other of others) {
    const found = await store.stat({ bucket: other.bucket, key: other.object_key });
    if (found && (other.byte_size === null || found.size === Number(other.byte_size))) standing.push(other.id);
    else lost.push({ id: other.id, state: found ? "damaged" : "missing" });
  }
  const own = await store.stat({ bucket: due.bucket, key: due.object_key });
  const decided = await withTransaction(pool, async (tx) => {
    enterLockRank(tx, "blob");
    const content = (await tx.query<{ byte_size: string | null }>("SELECT byte_size FROM file_blobs WHERE id = $1 FOR UPDATE", [due.blob_id])).rows[0];
    const now = (await tx.query<{ used: boolean; standing: boolean; named: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM file_versions v WHERE v.blob_id = l.blob_id) AS used,
              EXISTS (SELECT 1 FROM file_blob_locations other WHERE other.blob_id = l.blob_id AND other.state = 'available' AND other.id <> ALL($2::varchar[])) AS standing,
              l.bucket = 'artifacts' AND ${namedByArtifactSql("l.object_key")} AS named
         FROM file_blob_locations l WHERE l.id = $1 AND l.blob_id = $3 AND l.state = 'deleting' AND l.delete_after <= now()`,
      [due.id, lost.map((copy) => copy.id), due.blob_id])).rows[0];
    if (!content || !now) return "changed";
    const unread = now.used && content.byte_size === null;
    const last = now.used && !now.standing && (unread || own?.size === Number(content.byte_size));
    if (!own || !(now.named || last)) return unread ? "changed" : "remove";
    for (const copy of lost) {
      await tx.query("UPDATE file_blob_locations SET state = $2, checked_at = now() WHERE id = $1 AND state = 'available'", [copy.id, copy.state]);
    }
    // Nobody has read it for a day; the integrity check does so first.
    await tx.query("UPDATE file_blob_locations SET state = 'available', delete_after = NULL, checked_at = NULL WHERE id = $1", [due.id]);
    return "kept";
  });
  if (decided !== "remove") return decided;
  if (!await turn.remove({ bucket: due.bucket, key: due.object_key })) return "changed";
  await withTransaction(pool, async (tx) => {
    enterLockRank(tx, "blob");
    await tx.query("SELECT id FROM file_blobs WHERE id = $1 FOR UPDATE", [due.blob_id]);
    await tx.query("DELETE FROM file_blob_locations WHERE id = $1 AND state = 'deleting'", [due.id]);
    await deleteEmptyContents(tx, [due.blob_id]);
  });
  return "removed";
}

/** Whether a row names each key of bucket `files`, asked of all that can in one statement, so that an object moving between them is always named. */
const unnamedOf = async (db: Queryable, keys: readonly string[]) => (await db.query<{ key: string }>(
  `SELECT key FROM unnest($1::text[]) AS key
    WHERE NOT EXISTS (SELECT 1 FROM file_blob_locations WHERE backend = 'server_local' AND bucket = 'files' AND object_key = key)
      AND NOT EXISTS (SELECT 1 FROM file_ingests WHERE bucket = 'files' AND object_key = key)
      AND NOT EXISTS (SELECT 1 FROM file_derivatives WHERE backend = 'server_local' AND bucket = 'files' AND object_key = key)`, [keys])).rows.map((row) => row.key);

export interface UnnamedObjects {
  /** Objects in the bucket. */
  objects: number;
  unnamed: number;
  /** The objects to remove; none when there are too many to be leftovers. */
  removable: string[];
}

/** Looks for objects in bucket `files` that no row names, and decides whether they may go. */
export async function findUnnamedObjects(config: ServerConfig, db: Queryable, now = Date.now()): Promise<UnnamedObjects> {
  const found: UnnamedObjects = { objects: 0, unnamed: 0, removable: [] };
  let old: string[] = [];
  const ask = async () => {
    const unnamed = await unnamedOf(db, old);
    found.unnamed += unnamed.length;
    if (found.unnamed <= UNNAMED_LIMIT) found.removable.push(...unnamed);
    old = [];
  };
  for await (const { key, writtenAt } of fileObjectStore(config).list("files")) {
    found.objects += 1;
    if (now - writtenAt.getTime() < UNNAMED_AGE_MS) continue;
    old.push(key);
    if (old.length === 1_000) await ask();
  }
  await ask();
  if (found.unnamed > UNNAMED_LIMIT || found.unnamed * 10 > found.objects) found.removable = [];
  return found;
}

export interface ObjectSweep {
  removed: number;
  /** Copies kept because the one that made them surplus was gone, or because an Artifact names them. */
  kept: number;
  /** Null when bucket `files` is new or not mounted. */
  unnamed: UnnamedObjects | null;
  unnamedRemoved: number;
  failures: unknown[];
}

/** Removes objects whose time has come and leftovers that no row names. */
export async function sweepObjects(config: ServerConfig, pool: Pool): Promise<ObjectSweep> {
  const { ready } = await bucketsNow(config, pool);
  const result: ObjectSweep = { removed: 0, kept: 0, unnamed: null, unnamedRemoved: 0, failures: [] };
  if (!ready.length) return result;
  const unnamed = result.unnamed = ready.includes("files") ? await findUnnamedObjects(config, pool) : null;
  const nextLocations = async (after: DueLocation | null) => (await pool.query<DueLocation>(
    `SELECT id, blob_id, bucket, object_key, delete_after::text AS due FROM file_blob_locations
      WHERE state = 'deleting' AND delete_after <= now() AND bucket = ANY($1::text[])
        AND ($2::timestamptz IS NULL OR (delete_after, id) > ($2::timestamptz, $3::varchar))
      ORDER BY delete_after, id LIMIT ${BATCH}`, [ready, after?.due ?? null, after?.id ?? null])).rows;
  let locations = await nextLocations(null);
  const { rows: covers } = await pool.query<{ id: string; bucket: FileBucket; object_key: string | null }>(
    `SELECT id, bucket, object_key FROM file_derivatives WHERE state = 'deleting' AND delete_after <= now() AND bucket = ANY($1::text[])
      ORDER BY delete_after, id LIMIT ${EXPIRE_LIMIT}`, [ready]);
  if (!locations.length && !covers.length && !unnamed?.removable.length) return result;
  await removing(config, async (turn) => {
    const each = async <T>(items: readonly T[], work: (item: T) => Promise<void>): Promise<void> => {
      for (const item of items) {
        if (!turn.timeLeft()) return;
        await work(item).catch((error: unknown) => { result.failures.push(error); });
      }
    };
    while (locations.length && turn.timeLeft()) {
      await each(locations, async (due) => {
        const outcome = await removeLocation(config, pool, turn, due);
        if (outcome === "removed") result.removed += 1;
        if (outcome === "kept") result.kept += 1;
      });
      locations = await nextLocations(locations.at(-1)!);
    }
    await each(covers, async (cover) => {
      if (cover.object_key && !await turn.remove({ bucket: cover.bucket, key: cover.object_key })) return;
      result.removed += (await pool.query("DELETE FROM file_derivatives WHERE id = $1 AND state = 'deleting'", [cover.id])).rowCount ?? 0;
    });
    await each(unnamed?.removable ?? [], async (key) => {
      if (!(await unnamedOf(pool, [key])).length) return;
      if (!await turn.remove({ bucket: "files", key })) return;
      result.unnamedRemoved += 1;
    });
  });
  return result;
}
