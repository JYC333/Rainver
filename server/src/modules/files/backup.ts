import { join, resolve, sep } from "node:path";
import type { ServerConfig } from "../../config.js";
import type { Pool } from "../../db/pool.js";
import type { Queryable } from "../routeUtils/common.js";
import { enqueueContentVerification } from "./contentVerification.js";
import { FILE_BUCKET_MARKER } from "./store/localObjectStore.js";
import { bucketRoots } from "./store/index.js";

/*
 * What a backup must hold of the file store. The backup reads it in the
 * snapshot of its database dump, so both name the same objects.
 */

export interface StoredObject {
  id: string;
  path: string;
  /** Null when nobody knows it. */
  sha256: string | null;
  /** False while nothing here has read the content, even if its hash is known from elsewhere. */
  verified: boolean;
  bytes: number | null;
}

export interface StoredObjects {
  copies: StoredObject[];
  /** Covers can be drawn again, so a backup may lack one. */
  covers: StoredObject[];
  /** False for a file of the store that the snapshot does not name, such as an unfinished upload. Files elsewhere are not the store's to judge. */
  belongs(path: string): boolean;
}

/** What `db` shows of the file store. A database from before it holds nothing. */
export async function storedObjects(db: Queryable, config: ServerConfig): Promise<StoredObjects> {
  const roots = bucketRoots(config), known = (await db.query<{ known: boolean }>("SELECT to_regclass('public.file_blob_locations') IS NOT NULL AS known")).rows[0]!.known;
  const copies = !known ? [] : (await db.query<{ id: string; bucket: "files" | "artifacts"; object_key: string; sha256: string | null; verified: boolean; byte_size: string | null }>(
    `SELECT l.id, l.bucket, l.object_key, b.sha256, b.verified_at IS NOT NULL AS verified, b.byte_size FROM file_blob_locations l JOIN file_blobs b ON b.id = l.blob_id
      WHERE l.state = 'available' ORDER BY l.id`)).rows
    .map((row) => ({ id: row.id, path: join(roots[row.bucket], row.object_key), sha256: row.sha256, verified: row.verified, bytes: row.byte_size === null ? null : Number(row.byte_size) }));
  const covers = !known ? [] : (await db.query<{ id: string; object_key: string }>(
    "SELECT id, object_key FROM file_derivatives WHERE state = 'ready' AND object_key IS NOT NULL ORDER BY id")).rows
    .map((row) => ({ id: row.id, path: join(roots.files, row.object_key), sha256: null, verified: false, bytes: null }));
  const root = resolve(roots.files), named = new Set([join(root, FILE_BUCKET_MARKER), ...[...copies, ...covers].map((object) => object.path)]);
  return { copies, covers, belongs: (path) => !path.startsWith(root + sep) || named.has(path) };
}

/**
 * Lets the next integrity check take these first, which records what is really
 * lost. One pass looks at a thousand contents, so more are not asked for.
 */
export async function requestCheck(pool: Pool, copies: readonly StoredObject[], covers: readonly StoredObject[] = []): Promise<void> {
  // One row at a time: the lifecycle locks the locations of one content in an order of its own.
  for (const { id } of copies.slice(0, 1_000)) await pool.query("UPDATE file_blob_locations SET checked_at = NULL WHERE id = $1", [id]);
  for (const { id } of covers.slice(0, 1_000)) await pool.query("UPDATE file_derivatives SET checked_at = NULL WHERE id = $1", [id]);
  // Content that nothing has read yet is not the integrity check's but its verification's.
  if (copies.some((copy) => !copy.verified)) await enqueueContentVerification(pool);
}
