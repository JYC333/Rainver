import type { ServerConfig } from "../../config.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { readInstanceOperationsPolicyIn } from "../settings/instanceOperations.js";
import { StoreUnavailableError, type FileBucket, type FileObjectStore } from "./store/index.js";

export const MAX_OPEN_INGESTS = 100;
/** What an upload must leave free on the disk every person shares. */
export const DISK_RESERVE_BYTES = 1024 * 1024 * 1024;

/** The disk everyone shares has no room; not the person's quota, and not theirs to clear. */
export class InstanceStorageFullError extends HttpError {
  constructor() {
    super(507, "The server's storage is full", { detail: "The server's storage is full", code: "instance_storage_full" });
  }
}

/** Creates the person's account if there is none and locks it, so admissions of one person follow one another. */
export async function lockStorageAccount(tx: Queryable, userId: string): Promise<void> {
  await tx.query("INSERT INTO file_storage_accounts (user_id, updated_at) VALUES ($1, now()) ON CONFLICT (user_id) DO NOTHING", [userId]);
  await tx.query("SELECT user_id FROM file_storage_accounts WHERE user_id = $1 FOR UPDATE", [userId]);
}

export interface StorageUsage {
  quotaBytes: number;
  /** Distinct verified content of the person's live versions across Spaces, older versions and the recycle bin included. */
  usedBytes: number;
  /** The part of it that only older versions hold, and the part that only the recycle bin holds. */
  olderVersionsBytes: number;
  recycleBinBytes: number;
  /** What open ingests may add to it. A copy of content that is in it already adds nothing. */
  reservedBytes: number;
  openIngests: number;
}

/** SQL: an ingest that a person began: their upload, import or copy. Only those say where the file shall go. */
export const BEGUN_BY_PERSON_SQL = "intent_json ? 'target'";
/**
 * SQL: an ingest that counts among the person's unfinished ones. Whatever they began counts until it has a place or ends,
 * also while nobody knows its size. A download that a site began counts only while it holds room.
 */
const UNFINISHED_SQL = `(reserved_bytes > 0 OR (${BEGUN_BY_PERSON_SQL} AND state IN ('receiving', 'verifying', 'received') AND expires_at > now()))`;

/** Computed from the rows in one statement, never kept as a counter. */
export async function storageUsage(db: Queryable, config: ServerConfig, userId: string): Promise<StorageUsage> {
  const row = (await db.query<{ quota: string | null; used: string; older: string; bin: string; reserved: string; open: string }>(
    `WITH content AS (
       SELECT min(b.byte_size) AS byte_size, bool_and(f.trashed_at IS NOT NULL) AS in_bin,
              bool_and(f.trashed_at IS NOT NULL OR EXISTS (
                SELECT 1 FROM file_versions newer WHERE newer.file_id = v.file_id AND newer.ordinal > v.ordinal AND newer.purged_at IS NULL)) AS superseded
         FROM file_versions v JOIN files f ON f.id = v.file_id JOIN file_blobs b ON b.id = v.blob_id
        WHERE v.charged_user_id = $1 AND v.purged_at IS NULL AND b.verified_at IS NOT NULL
        GROUP BY b.sha256)
     SELECT (SELECT quota_bytes FROM file_storage_accounts WHERE user_id = $1) AS quota,
            (SELECT COALESCE(sum(byte_size), 0) FROM content) AS used,
            (SELECT COALESCE(sum(byte_size), 0) FROM content WHERE superseded AND NOT in_bin) AS older,
            (SELECT COALESCE(sum(byte_size), 0) FROM content WHERE in_bin) AS bin,
            (SELECT COALESCE(sum(i.reserved_bytes), 0) FROM file_ingests i WHERE i.user_id = $1 AND i.reserved_bytes > 0
                AND NOT (i.intent_json ? 'known_original_sha256' AND EXISTS (
                  SELECT 1 FROM file_versions v JOIN file_blobs same ON same.id=v.blob_id AND same.verified_at IS NOT NULL
                  WHERE same.sha256=i.intent_json->>'known_original_sha256' AND v.charged_user_id=$1 AND v.purged_at IS NULL))
                AND NOT (i.kind = 'copy' AND EXISTS (
                  SELECT 1 FROM file_versions source JOIN file_blobs copied ON copied.id = source.blob_id AND copied.verified_at IS NOT NULL
                    JOIN file_blobs same ON same.sha256 = copied.sha256 AND same.verified_at IS NOT NULL
                    JOIN file_versions v ON v.blob_id = same.id AND v.charged_user_id = $1 AND v.purged_at IS NULL
                   WHERE source.id = i.intent_json->'source'->>'version_id'))) AS reserved,
            (SELECT count(*) FROM file_ingests WHERE user_id = $1 AND ${UNFINISHED_SQL}) AS open`,
    [userId],
  )).rows[0]!;
  return {
    quotaBytes: row.quota === null
      ? (await readInstanceOperationsPolicyIn(db, config)).file_storage_default_quota_bytes
      : Number(row.quota),
    usedBytes: Number(row.used),
    olderVersionsBytes: Number(row.older),
    recycleBinBytes: Number(row.bin),
    reservedBytes: Number(row.reserved),
    openIngests: Number(row.open),
  };
}

/** Content already charged to this account adds no bytes to its quota. */
export async function paidStorageDigests(db: Queryable, userId: string, digests: string[]) {
  if (!digests.length) return new Set<string>();
  const { rows } = await db.query<{ sha256: string }>(`SELECT DISTINCT b.sha256
    FROM file_versions v JOIN file_blobs b ON b.id=v.blob_id
    WHERE v.charged_user_id=$1 AND v.purged_at IS NULL AND b.verified_at IS NOT NULL AND b.sha256=ANY($2::varchar[])`,
  [userId, digests]);
  return new Set(rows.map(row => row.sha256));
}

export async function pendingStorageBytes(db: Queryable, config: ServerConfig, userId: string, inputs: { digest: string; size: number }[]) {
  const unique = new Map(inputs.map(input => [input.digest, input.size]));
  const [usage, paid] = await Promise.all([storageUsage(db, config, userId), paidStorageDigests(db, userId, [...unique.keys()])]);
  const required = [...unique].reduce((sum, [digest, size]) => sum + (paid.has(digest) ? 0 : size), 0);
  return { required, available: Math.max(0, usage.quotaBytes - usage.usedBytes - usage.reservedBytes) };
}

/** Admits `bytes` to the person's quota; nothing always fits, also over a lowered quota. The caller holds their storage account. `counted`: they are for an ingest that is among the unfinished ones already. */
export async function admitToQuota(tx: Queryable, config: ServerConfig, userId: string, bytes: number, { counted = false } = {}): Promise<void> {
  const usage = await storageUsage(tx, config, userId);
  if (!counted && usage.openIngests >= MAX_OPEN_INGESTS) {
    throw new HttpError(429, "Too many unfinished uploads", { code: "file_too_many_uploads", limit: MAX_OPEN_INGESTS });
  }
  if (bytes > 0 && usage.usedBytes + usage.reservedBytes + bytes > usage.quotaBytes) {
    throw new HttpError(409, "The file does not fit into your storage", {
      code: "storage_quota_exceeded",
      quota_bytes: usage.quotaBytes, used_bytes: usage.usedBytes, reserved_bytes: usage.reservedBytes,
    });
  }
}

const lockDisk = (tx: Queryable) => tx.query("SELECT pg_advisory_xact_lock(hashtextextended('rainver.file_storage.disk', 0))");

/** Whether rows name objects in the bucket: `used` ones that the store has held, or joined originals nobody has looked at yet. */
async function bucketNamed(db: Queryable, bucket: FileBucket): Promise<{ used: boolean; joined: boolean }> {
  return (await db.query<{ used: boolean; joined: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM file_blob_locations WHERE bucket = $1 AND (bucket <> 'artifacts' OR checked_at IS NOT NULL))
         OR EXISTS (SELECT 1 FROM file_ingests WHERE bucket = $1 AND object_key IS NOT NULL)
         OR EXISTS (SELECT 1 FROM file_derivatives WHERE bucket = $1 AND object_key IS NOT NULL) AS used,
            EXISTS (SELECT 1 FROM file_blob_locations WHERE bucket = $1) AS joined`,
    [bucket],
  )).rows[0]!;
}

/** `new`: no object was ever stored in the bucket. `missing`: rows name some, and its storage is not mounted. */
export async function bucketState(db: Queryable, store: FileObjectStore, bucket: FileBucket): Promise<"ready" | "new" | "missing"> {
  if (await store.bucketReady(bucket)) return "ready";
  const { used, joined } = await bucketNamed(db, bucket);
  return used || joined ? "missing" : "new";
}

/**
 * Creates a bucket nothing was stored in yet. One that should hold objects is
 * not mounted and throws `StoreUnavailableError`. `artifacts` existed before
 * it had a marker: joined originals that nobody has looked at yet say so, and
 * then a root with anything in it is that storage.
 */
export async function ensureBucket(tx: Queryable, store: FileObjectStore, bucket: FileBucket): Promise<void> {
  if (await store.bucketReady(bucket)) return;
  await lockDisk(tx);
  const known = await bucketNamed(tx, bucket);
  if (known.used || (known.joined && await store.bucketEmpty(bucket))) throw new StoreUnavailableError();
  await store.createBucket(bucket);
}

/** Admits `bytes` to the disk under one instance-wide lock, held until the reservation commits. Nothing always fits. */
export async function admitToDisk(tx: Queryable, store: FileObjectStore, bytes: number, bucket: FileBucket = "files"): Promise<void> {
  await lockDisk(tx);
  await ensureBucket(tx, store, bucket);
  if (bytes === 0) return;
  const outstanding = Number((await tx.query<{ bytes: string }>(
    "SELECT COALESCE(sum(reserved_bytes - received_bytes), 0) AS bytes FROM file_ingests WHERE reserved_bytes > 0",
  )).rows[0]!.bytes);
  if (await store.freeBytes(bucket) - outstanding - bytes < DISK_RESERVE_BYTES) throw new InstanceStorageFullError();
}
