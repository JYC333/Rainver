import { randomUUID } from "node:crypto";
import type { FileUseRef } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { admitToDisk, admitToQuota, InstanceStorageFullError, lockStorageAccount, paidStorageDigests, storageUsage } from "./admission.js";
import { recordLocation, takeBlob } from "./commit.js";
import { dropLostCopies, verifyContent } from "./contentVerification.js";
import { requestCover } from "./covers.js";
import { UPLOAD_IDLE_SQL } from "./ingests.js";
import { enterLockRank, type FileInUse } from "./locks.js";
import { fileObjectStore, StoreFullError, StoreUnavailableError } from "./store/index.js";
import { ContentExaminer, type ExaminedObject } from "./verification.js";

/*
 * How the server's own writers save an original: links and collections. The bytes are stored first, outside any transaction; the
 * writer then places them in the transaction that writes its own rows.
 */

export interface StoredOriginal extends ExaminedObject {
  ingestId: string;
  byteSize: number;
  quotaRecheck?: boolean;
}

export interface OriginalToStore {
  spaceId: string;
  kind: "link" | "upload";
  /** Who pays. Null only for a link that nobody in particular saved. */
  chargedUserId: string | null;
  fileName: string;
  byteSize: number;
  bytes: Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
  originUri?: string | null;
  expectedDigest?: string;
}

/** Bounded for the row; the extension stays. */
export function originalFileName(title: string, extension: string): string {
  const name = title.trim().slice(0, 500) || "document";
  return name.toLowerCase().endsWith(extension) ? name : name + extension;
}

/** Stores a whole original after admission to the payer's quota and the disk. The caller places it or gives it back. */
export async function storeOriginal(config: ServerConfig, db: Queryable, input: OriginalToStore, signal?: AbortSignal): Promise<StoredOriginal> {
  const store = fileObjectStore(config), ingestId = randomUUID(), key = `${input.spaceId}/${randomUUID()}`;
  let quotaRecheck = false;
  try {
    await withQueryableTransaction(db, async (tx) => {
      if (input.chargedUserId) {
        enterLockRank(tx, "account");
        await lockStorageAccount(tx, input.chargedUserId);
        if (input.expectedDigest) {
          quotaRecheck = (await paidStorageDigests(tx, input.chargedUserId, [input.expectedDigest])).has(input.expectedDigest);
        }
        await admitToQuota(tx, config, input.chargedUserId, quotaRecheck ? 0 : input.byteSize);
      }
      await admitToDisk(tx, store, input.byteSize);
      await tx.query(
        `INSERT INTO file_ingests (id, space_id, user_id, kind, file_name, declared_bytes, reserved_bytes, received_bytes,
                                   object_key, state, intent_json, origin_uri, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6, 0, $7, 'receiving', $9::jsonb, $8, now() + ${UPLOAD_IDLE_SQL}, now(), now())`,
        [ingestId, input.spaceId, input.chargedUserId, input.kind, input.fileName, input.byteSize, key, input.originUri ?? null, JSON.stringify(quotaRecheck ? { known_original_sha256: input.expectedDigest } : {})],
      );
    });
    const examiner = new ContentExaminer();
    const passing = async function* () {
      for await (const chunk of input.bytes) {
        signal?.throwIfAborted();
        examiner.update(chunk);
        yield chunk;
      }
    };
    const size = await store.append({ bucket: "files", key }, 0, passing(), input.byteSize);
    if (size !== input.byteSize) throw new Error("The original changed while it was being stored");
    const found = await examiner.result();
    if (input.expectedDigest && input.expectedDigest !== found.sha256) throw new Error("The original content changed");
    await db.query(
      `UPDATE file_ingests SET state = 'received', received_bytes = $2, sha256 = $3, media_type = $4, updated_at = now()
        WHERE id = $1 AND state = 'receiving'`, [ingestId, size, found.sha256, found.mediaType]);
    await dropLostCopies(config, db, input.spaceId, found.sha256);
    return { ingestId, byteSize: size, ...found, quotaRecheck };
  } catch (error) {
    await discardOriginal(db, ingestId).catch(() => undefined);
    if (error instanceof StoreFullError) throw new InstanceStorageFullError();
    throw storeRefusal(error);
  }
}

/** Before placing an original whose bytes were already charged, recheck
 * under the account lock in case the last charged version was purged. */
export async function recheckOriginalQuota(tx: Queryable, config: ServerConfig, userId: string, originals: StoredOriginal[]) {
  const recheck = originals.filter(original => original.quotaRecheck);
  if (!recheck.length) return;
  enterLockRank(tx, "account");
  await lockStorageAccount(tx, userId);
  const paid = await paidStorageDigests(tx, userId, recheck.map(original => original.sha256));
  if (recheck.every(original => paid.has(original.sha256))) return;
  const usage = await storageUsage(tx, config, userId);
  if (usage.usedBytes + usage.reservedBytes > usage.quotaBytes) {
    throw new HttpError(409, "The file does not fit into your storage", { code: "storage_quota_exceeded" });
  }
}

/** Storage that is not mounted, as the modules that place originals see it. */
const storeRefusal = (error: unknown) =>
  error instanceof StoreUnavailableError ? new HttpError(503, "The file storage is not available", { code: "file_store_unavailable" }) : error;

/** A large link that a download job has received and verified. Null for one that is not waiting for its place. */
export async function receivedOriginal(config: ServerConfig, db: Queryable, spaceId: string, ingestId: string): Promise<StoredOriginal | null> {
  const row = (await db.query<{ received_bytes: string; sha256: string; media_type: string }>(
    `SELECT received_bytes, sha256, media_type FROM file_ingests
      WHERE id = $1 AND space_id = $2 AND kind = 'link' AND state = 'received' AND expires_at > now()`, [ingestId, spaceId])).rows[0];
  if (!row) return null;
  await dropLostCopies(config, db, spaceId, row.sha256).catch((error: unknown) => { throw storeRefusal(error); });
  return { ingestId, byteSize: Number(row.received_bytes), sha256: row.sha256, mediaType: row.media_type };
}

/** Gives an original back that was not placed: its reservation at once, its bytes with the next `removeEndedIngests`. */
export async function discardOriginal(db: Queryable, ingestId: string): Promise<void> {
  await db.query(
    `UPDATE file_ingests SET state = 'cancelled', reserved_bytes = 0, updated_at = now()
      WHERE id = $1 AND state IN ('receiving', 'verifying', 'received')`, [ingestId]);
}

export interface VersionContent {
  versionId: string;
  fileId: string;
  /** Known once the bytes were verified, or recorded by the capture they came from. */
  sha256: string | null;
}

/** What a version holds now. With `config`, bytes that nothing has read yet are read first; never call that in a transaction. */
export async function versionContent(db: Queryable, spaceId: string, versionId: string, config?: ServerConfig): Promise<VersionContent | null> {
  const read = async () => (await db.query<{ blob_id: string; file_id: string; sha256: string | null; verified: boolean; available: boolean }>(
    `SELECT b.id AS blob_id, v.file_id, b.sha256, b.verified_at IS NOT NULL AS verified,
            EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'available') AS available
       FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id WHERE v.id = $1 AND v.space_id = $2`, [versionId, spaceId])).rows[0];
  let row = await read();
  if (config && row?.available && !row.verified) {
    await verifyContent(config, db, row.blob_id);
    row = await read();
  }
  return row ? { versionId, fileId: row.file_id, sha256: row.sha256 } : null;
}

/** Whether a good copy of a version is where it is recorded, by presence and size as when it is opened. Reads none of it. */
export async function versionInStorage(config: ServerConfig, db: Queryable, spaceId: string, versionId: string): Promise<boolean> {
  const { rows } = await db.query<{ bucket: "files" | "artifacts"; object_key: string; byte_size: string | null }>(
    `SELECT l.bucket, l.object_key, b.byte_size FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
       JOIN file_blob_locations l ON l.blob_id = b.id AND l.state = 'available' WHERE v.id = $1 AND v.space_id = $2`, [versionId, spaceId]);
  for (const row of rows) {
    const found = await fileObjectStore(config).stat({ bucket: row.bucket, key: row.object_key });
    if (found && (row.byte_size === null || found.size === Number(row.byte_size))) return true;
  }
  return false;
}

/** The versions of the same file that hold the same bytes, itself included. */
export async function versionsWithSameContent(db: Queryable, spaceId: string, versionId: string): Promise<string[]> {
  return (await db.query<{ id: string }>(
    `SELECT other.id FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id
       JOIN file_versions other ON other.file_id = v.file_id JOIN file_blobs same ON same.id = other.blob_id
      WHERE v.id = $1 AND v.space_id = $2 AND (same.id = b.id OR same.sha256 = b.sha256)`, [versionId, spaceId])).rows.map((row) => row.id);
}

export interface PlacedOriginal {
  fileId: string;
  versionId: string;
  ordinal: number;
  /** Whether the file is new and still needs its use (`addOriginalUse`). */
  newFile: boolean;
}

export interface OriginalPlacement {
  spaceId: string;
  original: StoredOriginal;
  fileName: string;
  /** The object that shows it. Several originals of one object become successive versions of one file. */
  endpointId: string;
  /** The locked file that shows the object now (`lockForWrite`); without one a new file is made. */
  file: FileInUse | null;
  /** Who holds a new file. */
  holder: { projectId: string } | { userId: string };
  chargedUserId: string | null;
  createdByUserId: string | null;
  originKind: "link" | "upload";
  originUri?: string | null;
  /** Keeps the newest version instead of adding one when it already is this content. */
  keepSame?: boolean;
}

const byText = <T>(items: readonly T[], text: (item: T) => string): T[] => [...items].sort((a, b) => (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0));

/** Takes the ingests (rank 7), then their contents (rank 8), and returns the content of each original by its ingest. */
async function takeOriginals(tx: Queryable, spaceId: string, originals: readonly StoredOriginal[]): Promise<Map<string, string>> {
  enterLockRank(tx, "ingest");
  const ingests = new Map((await tx.query<{ id: string; object_key: string; bucket: "files" | "artifacts" }>(
    `SELECT id, object_key, bucket FROM file_ingests
      WHERE id = ANY($1::varchar[]) AND space_id = $2 AND state = 'received' AND object_key IS NOT NULL ORDER BY id FOR UPDATE`,
    [originals.map((original) => original.ingestId), spaceId])).rows.map((row) => [row.id, row]));
  const taken = new Map<string, string>();
  for (const original of byText(originals, (each) => each.sha256)) {
    if (taken.has(original.ingestId)) continue;
    const ingest = ingests.get(original.ingestId);
    if (!ingest) throw new HttpError(409, "The stored original is no longer waiting for its place", { code: "file_upload_not_ready" });
    const blobId = await takeBlob(tx, spaceId, original);
    await recordLocation(tx, spaceId, blobId, { bucket: ingest.bucket, key: ingest.object_key });
    taken.set(original.ingestId, blobId);
  }
  return taken;
}

const endIngest = (tx: Queryable, original: StoredOriginal, versionId: string) => tx.query(
  "UPDATE file_ingests SET state = 'committed', reserved_bytes = 0, object_key = NULL, version_id = $2, updated_at = now() WHERE id = $1",
  [original.ingestId, versionId]);

/**
 * Makes each stored original the newest version of its object's file, or the
 * first of a new one, in the order given and under the locks of one
 * `lockForWrite`. A transaction places all its originals in one call. The
 * caller writes the rows of its own object, and there is no other: a file whose
 * versions the server fetches has one place (`placeAt`), because nobody decides
 * then who else may read what arrives.
 */
export async function placeOriginals(tx: Queryable, inputs: readonly OriginalPlacement[]): Promise<PlacedOriginal[]> {
  if (!inputs.length) return [];
  if (inputs.some((input) => input.file && input.file.uses.length > 1)) throw new Error("A file with several places takes no version from the server");
  const taken = await takeOriginals(tx, inputs[0]!.spaceId, inputs.map((input) => input.original));
  const files = new Map<string, { id: string; newest: { id: string; ordinal: number; blobId: string } }>();
  const placed: PlacedOriginal[] = [];
  for (const input of inputs) {
    const blobId = taken.get(input.original.ingestId)!;
    const known = input.file?.id ?? input.endpointId;
    let file = files.get(known) ?? input.file;
    const newFile = !file;
    if (file && input.keepSame && file.newest.blobId === blobId) {
      await endIngest(tx, input.original, file.newest.id);
      placed.push({ fileId: file.id, versionId: file.newest.id, ordinal: file.newest.ordinal, newFile });
      continue;
    }
    const fileId = file?.id ?? randomUUID(), versionId = randomUUID(), ordinal = (file?.newest.ordinal ?? 0) + 1;
    if (file) await tx.query("UPDATE files SET updated_at = now() WHERE id = $1", [fileId]);
    else {
      await tx.query(
        `INSERT INTO files (id, space_id, holder_user_id, project_id, created_by_user_id, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, now(), now())`,
        [fileId, input.spaceId, "userId" in input.holder ? input.holder.userId : null, "projectId" in input.holder ? input.holder.projectId : null, input.createdByUserId]);
    }
    await tx.query(
      `INSERT INTO file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, origin_uri, created_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())`,
      [versionId, input.spaceId, fileId, ordinal, blobId, input.fileName, input.chargedUserId, input.originKind, input.originUri ?? null, input.createdByUserId]);
    await requestCover(tx, input.spaceId, input.original.mediaType);
    await endIngest(tx, input.original, versionId);
    file = { id: fileId, newest: { id: versionId, ordinal, blobId } };
    files.set(known, file);
    placed.push({ fileId, versionId, ordinal, newFile });
  }
  return placed;
}

export const placeOriginal = async (tx: Queryable, input: OriginalPlacement): Promise<PlacedOriginal> => (await placeOriginals(tx, [input]))[0]!;

/** Shows a new file at the object that was made for it. */
export async function addOriginalUse(tx: Queryable, spaceId: string, placed: PlacedOriginal, use: FileUseRef & { noteId?: string; referencedAt?: string }, addedByUserId: string | null): Promise<void> {
  if (!placed.newFile) return;
  await tx.query(
    `INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, artifact_id, note_id, first_ordinal, added_by_user_id, created_at, note_referenced_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), $10)`,
    [use.kind === "note_attachment" ? use.id : randomUUID(), spaceId, placed.fileId, use.kind, use.kind === "source_item" ? use.id : null, use.kind === "project_document" ? use.id : null,
      use.noteId ?? null, placed.ordinal, addedByUserId, use.kind === "note_attachment" ? use.referencedAt ?? null : null]);
}

/**
 * Keeps a version whose bytes were fetched again: the new copy stands in when
 * the old one was lost, and is surplus otherwise. The version's file is locked.
 */
export async function keepVersion(tx: Queryable, spaceId: string, versionId: string, original: StoredOriginal): Promise<void> {
  const blobId = (await takeOriginals(tx, spaceId, [original])).get(original.ingestId)!;
  await tx.query("UPDATE file_versions SET blob_id = $2 WHERE id = $1 AND space_id = $3 AND blob_id <> $2", [versionId, blobId, spaceId]);
  await endIngest(tx, original, versionId);
}
