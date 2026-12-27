import type { FileUseRef } from "@rainver/protocol";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { findFiles, findFilesInUse, lockForWrite, type AccessLock, type FileInUse } from "./locks.js";
import { mayManage, mayManageTrashed, useNotFound } from "./placement.js";
import { describeUses } from "./reads.js";
import { authorizeFileUse, fileUseSites, type FileActor } from "./useSites.js";

import { RECYCLE_BIN_SQL } from "./recycle.js";

const notYours = () => new HttpError(403, "Only someone who manages this file can do that", { code: "file_not_yours" });

/** One place of a file, or every place of it that the person may manage. */
export type RemovalInput = { use: FileUseRef } | { file_id: string };

const placesOf = async (db: Queryable, spaceId: string, input: RemovalInput): Promise<FileUseRef[]> => "use" in input ? [input.use]
  : (await db.query<FileUseRef>(
    `SELECT use_kind AS kind, COALESCE(source_item_id, artifact_id, CASE WHEN use_kind = 'note_attachment' THEN id END) AS id FROM file_uses
      WHERE space_id = $1 AND file_id = $2 AND removed_at IS NULL ORDER BY use_kind, id`, [spaceId, input.file_id])).rows;

/** Locks a file and the objects that show it, and requires the site's manage right on the place, or on one of them. */
export async function authorizeRemoval(tx: Queryable, actor: FileActor, input: RemovalInput, lockAccess: AccessLock): Promise<void> {
  const asked = await placesOf(tx, actor.spaceId, input);
  if (!asked.length) throw useNotFound();
  const [file] = await lockForWrite(tx, {
    spaceId: actor.spaceId, userId: actor.userId, projects: [], chargedUserId: null, uses: asked, changesEndpoints: true,
  }, lockAccess);
  if (!file) throw useNotFound();
  for (const use of asked) if (await mayManage(tx, actor, use)) return;
  for (const use of asked) if (await authorizeFileUse(tx, { ...actor, includeOversight: false }, use)) throw notYours();
  throw useNotFound();
}

export interface Removal {
  file_id: string;
  trashed: boolean;
  purge_after: string | null;
  kept: { kind: FileUseRef["kind"]; label: string | null }[];
}

/**
 * Takes a file away from the place, or from every place the person manages,
 * and names those that still show it. With its last place it goes to the
 * recycle bin, in the same transaction.
 */
export async function removeUse(tx: Queryable, actor: FileActor, input: RemovalInput): Promise<Removal> {
  const asked = await placesOf(tx, actor.spaceId, input), [file] = await findFilesInUse(tx, actor.spaceId, asked);
  if (!file) throw useNotFound();
  const removed: FileUseRef[] = [];
  for (const use of asked) if (await mayManage(tx, actor, use)) removed.push(use);
  const left = file.uses.map((use) => use.ref).filter((ref) => !removed.some((use) => use.kind === ref.kind && use.id === ref.id));
  const titles = new Map((left.length ? (await describeUses(tx, { ...actor, includeOversight: false }, [file])).get(file.id)! : [])
    .map(({ use, title }) => [`${use.kind}:${use.id}`, title]));
  await tx.query(
    `UPDATE file_uses SET removed_at = now(), removed_by_user_id = $2
      WHERE file_id = $1 AND removed_at IS NULL AND use_kind || ':' || COALESCE(source_item_id, artifact_id, CASE WHEN use_kind = 'note_attachment' THEN id END) = ANY($3::text[])`,
    [file.id, actor.userId, removed.map((use) => `${use.kind}:${use.id}`)]);
  const { rows: [row] } = await tx.query<{ purge_after: string | Date | null }>(
    `UPDATE files SET updated_at = now()${left.length ? "" : `, trashed_at = now(), trashed_by_user_id = $2, purge_after = now() + ${RECYCLE_BIN_SQL}`}
      WHERE id = $1 RETURNING purge_after`, left.length ? [file.id] : [file.id, actor.userId]);
  for (const use of removed) await fileUseSites.writes(use.kind).detach(tx, actor, use.id);
  return {
    file_id: file.id, trashed: !left.length, purge_after: row?.purge_after ? new Date(row.purge_after).toISOString() : null,
    kept: left.map(({ kind, id }) => ({ kind, label: titles.get(`${kind}:${id}`) ?? null })),
  };
}

export async function authorizeRestore(tx: Queryable, actor: FileActor, fileId: string, lockAccess: AccessLock): Promise<void> {
  const [file] = await lockForWrite(tx, {
    spaceId: actor.spaceId, userId: actor.userId, projects: [], chargedUserId: null, uses: [], trashed: [fileId], changesEndpoints: true,
  }, lockAccess);
  if (!file) throw useNotFound();
  await assertManagesTrashed(tx, actor, file);
}

/** Requires the manage right on every place a file in the recycle bin had. Someone who manages none of them is not told of it. */
export async function assertManagesTrashed(tx: Queryable, actor: FileActor, file: FileInUse): Promise<void> {
  const uses = file.uses.map((use) => use.ref);
  if (await mayManageTrashed(tx, actor, uses)) return;
  for (const use of uses) if (await mayManage(tx, actor, use)) throw notYours();
  throw useNotFound();
}

/** Brings a file back with every place it had when it went to the recycle bin, or with none. */
export async function restoreFile(tx: Queryable, actor: FileActor, fileId: string): Promise<{ file_id: string; uses: FileUseRef[] }> {
  const [file] = await findFiles(tx, actor.spaceId, { trashed: [fileId] });
  if (!file) throw useNotFound();
  const uses = file.uses.map((use) => use.ref);
  // A later fetch may have given the same object a newer file.
  const newer = (await findFilesInUse(tx, actor.spaceId, uses)).flatMap((other) => other.uses.map((use) => use.ref))
    .filter((ref) => uses.some((use) => use.kind === ref.kind && use.id === ref.id));
  if (newer.length) throw restoreConflict(newer[0]!);
  await tx.query("UPDATE file_uses SET removed_at = NULL, removed_by_user_id = NULL WHERE file_id = $1 AND removed_at = (SELECT trashed_at FROM files WHERE id = $1)", [fileId]);
  await tx.query("UPDATE files SET trashed_at = NULL, trashed_by_user_id = NULL, purge_after = NULL, updated_at = now() WHERE id = $1", [fileId]);
  for (const use of uses) await fileUseSites.writes(use.kind).restore(tx, actor, use.id);
  return { file_id: fileId, uses };
}

/** Something newer stands where the file was. `use` names it when the person may know of it. */
export const restoreConflict = (use: FileUseRef | null) =>
  new HttpError(409, "Something newer is in this file's place", { code: "file_restore_conflict", use });
