import { FILE_PURGE_BATCH } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { DELETE_DELAY_SQL } from "./blobRetention.js";
import { enterLockRank, findFiles, lockForWrite, lockingTransaction, type AccessLock } from "./locks.js";
import { mayManageTrashed, useNotFound } from "./placement.js";
import { assertManagesTrashed } from "./removal.js";
import type { FileActor } from "./useSites.js";

/*
 * Destroying files of the recycle bin for good, at a person's word or once
 * their time is over. Only rows change here; the sweep removes the objects.
 */

/** What another module keeps for versions of a file and must go with them. */
export interface VersionDependent {
  /** The module that registers it. */
  owner: string;
  /**
   * Deletes the module's own rows for these versions, all that the file still
   * has. It runs once per file, while the purge holds the file and before it
   * touches any content. It takes none of the locks up to `file` (`LOCK_RANK`)
   * and does no file IO. An error leaves the file as it was.
   */
  purge(tx: Queryable, file: { spaceId: string; fileId: string; versionIds: readonly string[] }): Promise<void>;
}

const dependents = new Map<string, VersionDependent>();

/** One per owner, from the owning module's init path; registering again replaces its own. */
export function registerVersionDependent(dependent: VersionDependent): void {
  dependents.set(dependent.owner, dependent);
}

/** Test-only. */
export const __resetVersionDependentsForTests = (): void => dependents.clear();

/** SQL: whether an Artifact that could not join the files finds the object `key` of bucket `artifacts` by its path. Such an object stays. */
export const namedByArtifactSql = (key: string): string => `EXISTS (SELECT 1 FROM artifacts a WHERE a.storage_path = ${key})`;

/**
 * Gives up the objects of contents that no live version names: they are
 * removed a day later. The contents are locked.
 */
export async function releaseContents(tx: Queryable, blobIds: readonly string[]): Promise<number> {
  return (await tx.query(
    `UPDATE file_blob_locations l SET state = 'deleting', delete_after = now() + ${DELETE_DELAY_SQL}
      WHERE l.blob_id = ANY($1::varchar[]) AND l.state <> 'deleting'
        AND NOT EXISTS (SELECT 1 FROM file_versions v WHERE v.blob_id = l.blob_id)
        AND NOT (l.bucket = 'artifacts' AND ${namedByArtifactSql("l.object_key")})`,
    [blobIds])).rowCount ?? 0;
}

/**
 * Purges those of the files that are still in the recycle bin, and returns how
 * many that were. Their versions, contents and quota go in this transaction.
 */
export async function purgeFiles(tx: Queryable, fileIds: readonly string[], { due = false } = {}): Promise<number> {
  enterLockRank(tx, "file");
  const files = (await tx.query<{ id: string; space_id: string }>(
    `SELECT id, space_id FROM files WHERE id = ANY($1::varchar[]) AND trashed_at IS NOT NULL AND purged_at IS NULL${due ? " AND purge_after <= now()" : ""}
      ORDER BY id FOR UPDATE`, [fileIds])).rows;
  if (!files.length) return 0;
  const ids = files.map((file) => file.id);
  const versions = (await tx.query<{ id: string; file_id: string; blob_id: string }>(
    "SELECT id, file_id, blob_id FROM file_versions WHERE file_id = ANY($1::varchar[]) AND purged_at IS NULL ORDER BY file_id, ordinal", [ids])).rows;
  const inOrder = [...dependents.values()].sort((a, b) => (a.owner < b.owner ? -1 : 1));
  for (const file of files) {
    const versionIds = versions.filter((version) => version.file_id === file.id).map((version) => version.id);
    for (const dependent of inOrder) await dependent.purge(tx, { spaceId: file.space_id, fileId: file.id, versionIds });
  }
  const contents = [...new Set(versions.map((version) => version.blob_id))];
  enterLockRank(tx, "blob");
  await tx.query("SELECT id FROM file_blobs WHERE id = ANY($1::varchar[]) ORDER BY id FOR UPDATE", [contents]);
  await tx.query("UPDATE files SET purged_at = now(), updated_at = now() WHERE id = ANY($1::varchar[])", [ids]);
  await tx.query(
    `UPDATE file_derivatives SET state = 'deleting', delete_after = now() + ${DELETE_DELAY_SQL}
      WHERE version_id = ANY($1::varchar[]) AND state <> 'deleting'`, [versions.map((version) => version.id)]);
  await tx.query("UPDATE file_versions SET purged_at = now(), blob_id = NULL WHERE file_id = ANY($1::varchar[]) AND purged_at IS NULL", [ids]);
  await releaseContents(tx, contents);
  return files.length;
}

export type PurgeInput = { file_id: string } | { all: true };

/** Files of the recycle bin looked at for one purge of all of it. */
const TRASH_SCAN = 1_000;

interface OwnTrash {
  fileIds: string[];
  /** Whether there are more, or may be: no more than `TRASH_SCAN` files were looked at. */
  more: boolean;
}

/** The next files of this Space's recycle bin that the person pays for and may manage, those that go first before others. */
async function ownTrash(db: Queryable, actor: FileActor): Promise<OwnTrash> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM files f WHERE space_id = $1 AND trashed_at IS NOT NULL AND purged_at IS NULL
        AND EXISTS (SELECT 1 FROM file_versions v WHERE v.file_id = f.id AND v.charged_user_id = $2 AND v.purged_at IS NULL)
      ORDER BY purge_after, id LIMIT ${TRASH_SCAN}`, [actor.spaceId, actor.userId]);
  const found = new Map((await findFiles(db, actor.spaceId, { trashed: rows.map((row) => row.id) })).map((file) => [file.id, file]));
  const fileIds: string[] = [];
  for (const { id } of rows) {
    const file = found.get(id);
    if (!file || !await mayManageTrashed(db, actor, file.uses.map((use) => use.ref))) continue;
    if (fileIds.length === FILE_PURGE_BATCH) return { fileIds, more: true };
    fileIds.push(id);
  }
  return { fileIds, more: rows.length === TRASH_SCAN };
}

/**
 * What `authorizePurge` locked for `all` in each transaction. One transaction
 * purges for one person: the operation executor runs `execute` right after its
 * own `authorize`, so no second purge comes between them.
 */
const lockedTrash = new WeakMap<object, OwnTrash>();

/** Locks a purge. One named file needs the manage right on every place it had when it went, as bringing it back does. */
export async function authorizePurge(tx: Queryable, actor: FileActor, input: PurgeInput, lockAccess: AccessLock): Promise<void> {
  const lock = (trashed: readonly string[]) => lockForWrite(tx, {
    spaceId: actor.spaceId, userId: actor.userId, projects: [], chargedUserId: null, uses: [], trashed, changesEndpoints: false,
  }, lockAccess);
  if ("file_id" in input) {
    const [file] = await lock([input.file_id]);
    if (!file) throw useNotFound();
    return assertManagesTrashed(tx, actor, file);
  }
  const found = await ownTrash(tx, actor), fileIds: string[] = [];
  // Found without locks: a right that went before they were taken leaves its file where it is.
  for (const file of found.fileIds.length ? await lock(found.fileIds) : []) {
    if (await mayManageTrashed(tx, actor, file.uses.map((use) => use.ref))) fileIds.push(file.id);
  }
  lockedTrash.set(lockingTransaction(tx), { fileIds, more: found.more });
}

/** Purges what `authorizePurge` locked in this transaction, and nothing that went to the recycle bin since. */
export async function purgeTrash(tx: Queryable, actor: FileActor, input: PurgeInput): Promise<{ purged: number; more: boolean }> {
  if ("file_id" in input) {
    if (!await purgeFiles(tx, [input.file_id])) throw useNotFound();
    return { purged: 1, more: false };
  }
  const locked = lockedTrash.get(lockingTransaction(tx));
  if (!locked) throw new Error("A purge needs what its authorization locked");
  return { purged: await purgeFiles(tx, locked.fileIds), more: locked.more };
}
