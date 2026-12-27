import type { FileReceipt, FileTarget } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { dbPool, HttpError, type Queryable } from "../routeUtils/common.js";
import { OperationPreparationNeeded } from "../systemActions/operations/errors.js";
import { admitToQuota } from "./admission.js";
import { lockForTarget } from "./commit.js";
import { enterLockRank, findFiles, type AccessLock } from "./locks.js";
import { versionContent } from "./originals.js";
import { assertTypeAllowed, heldAt, placeAt, placedAt, placeNewFile, placeUse, receiptOf, useNotFound, usesReadAlone } from "./placement.js";
import { describeUses } from "./reads.js";
import type { FileActor } from "./useSites.js";

/** The newest version of a file outside the recycle bin. Nothing about access is decided here. */
export async function newestVersion(db: Queryable, spaceId: string, fileId: string): Promise<string> {
  const row = (await db.query<{ id: string }>(
    `SELECT v.id FROM files f JOIN file_versions v ON v.file_id = f.id AND v.purged_at IS NULL
      WHERE f.id = $1 AND f.space_id = $2 AND f.trashed_at IS NULL ORDER BY v.ordinal DESC LIMIT 1`, [fileId, spaceId])).rows[0];
  if (!row) throw useNotFound();
  return row.id;
}

/**
 * What a version holds. Content from before files that nothing has hashed yet
 * is read first, outside the command's transaction: a command that may still
 * prepare asks for that (`prepareContent`).
 */
export async function storedContent(db: Queryable, versionId: string, mayPrepare: boolean): Promise<{
  blobId: string; sha256: string; mediaType: string; byteSize: number; fileName: string;
}> {
  const row = (await db.query<{
    blob_id: string; sha256: string; verified: boolean; available: boolean; media_type: string; byte_size: string; file_name: string;
  }>(
    `SELECT b.id AS blob_id, b.sha256, b.verified_at IS NOT NULL AS verified, b.byte_size, b.media_type, v.file_name,
            EXISTS (SELECT 1 FROM file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'available') AS available
       FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id WHERE v.id = $1`, [versionId])).rows[0];
  if (!row) throw useNotFound();
  if (row.verified) return { blobId: row.blob_id, sha256: row.sha256, mediaType: row.media_type, byteSize: Number(row.byte_size), fileName: row.file_name };
  if (!row.available) throw new HttpError(409, "The file is no longer in storage", { code: "file_missing" });
  if (mayPrepare) throw new OperationPreparationNeeded();
  throw new HttpError(503, "The file could not be checked yet; try again", { code: "file_content_unverified" });
}

/**
 * Reads the newest content of a file that `storedContent` asked for. What stands in the way, the command's second pass
 * names; only storage that is not mounted is told here, because the rows do not show it.
 */
export async function prepareContent(config: ServerConfig, spaceId: string, fileId: string): Promise<void> {
  const db = dbPool(config);
  try {
    await versionContent(db, spaceId, await newestVersion(db, spaceId, fileId), config);
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
}

/** Admits a further version of known content. What the person already pays for costs them nothing more. */
export async function admitContent(
  tx: Queryable, config: ServerConfig, userId: string, content: { sha256: string; byteSize: number }, options: { counted?: boolean } = {},
): Promise<void> {
  const charged = (await tx.query(
    `SELECT 1 FROM file_versions v JOIN file_blobs b ON b.id = v.blob_id AND b.verified_at IS NOT NULL
      WHERE v.charged_user_id = $1 AND v.purged_at IS NULL AND b.sha256 = $2 LIMIT 1`, [userId, content.sha256])).rows.length > 0;
  await admitToQuota(tx, config, userId, charged ? 0 : content.byteSize, options);
}

export interface AddInput {
  file_id: string;
  target: FileTarget;
}

/** Locks an addition: the file itself when it may get a further use, only its newest version when the target has another holder. */
export async function authorizeAdd(tx: Queryable, actor: FileActor, input: AddInput, lockAccess: AccessLock): Promise<void> {
  const versionId = await newestVersion(tx, actor.spaceId, input.file_id);
  const [file] = await findFiles(tx, actor.spaceId, { versions: [versionId] });
  // Nobody makes a file they cannot read wait.
  if (!file || !(await usesReadAlone(tx, actor, file)).length) throw useNotFound();
  await lockForTarget(tx, actor, input.target, {
    uses: heldAt(file, actor, input.target) ? [file.uses[0]!.ref] : [], reads: [versionId], changesEndpoints: false,
    // Taking it into one's own Reading asks the places it was copied from as well.
    ...(input.target.project_id === null ? { originsOf: versionId } : {}),
  }, lockAccess);
}

/**
 * Shows a file at another place of its Space, under the locks of
 * `authorizeAdd`: at a further use of it or as a file of its own that names the
 * same content, as `placeAt` decides. No byte is copied.
 */
export async function addFile(tx: Queryable, config: ServerConfig, actor: FileActor, input: AddInput, mayPrepare: boolean): Promise<FileReceipt> {
  const { target } = input, versionId = await newestVersion(tx, actor.spaceId, input.file_id);
  const [file] = await findFiles(tx, actor.spaceId, { versions: [versionId] });
  if (!file) throw useNotFound();
  const [shown] = (await describeUses(tx, { ...actor, includeOversight: false }, [file])).get(file.id)!;
  if (!shown) throw useNotFound();
  const place = await placeAt(tx, actor, file, target);
  if (typeof place !== "string") return receiptOf(tx, actor, placedAt(file, place));
  const stored = await storedContent(tx, versionId, mayPrepare);
  if (target.kind === "reading") assertTypeAllowed(stored.mediaType);
  const content = { ...stored, title: shown.title };
  if (place === "further_use") return receiptOf(tx, actor, await placeUse(tx, actor, file, target, content));
  await admitContent(tx, config, actor.userId, stored, { counted: true });
  // The new version refers to the content, which stays while its file is held.
  enterLockRank(tx, "blob");
  return receiptOf(tx, actor, await placeNewFile(tx, actor, target, { ...content, origin: { kind: "copy", versionId } }));
}
