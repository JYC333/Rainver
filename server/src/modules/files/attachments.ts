import type { Queryable } from "../routeUtils/common.js";
import { lockForWrite, type AccessLock, type GateClosure } from "./locks.js";
import { readVersion, type ReadableVersion } from "./reads.js";
import type { FileActor } from "./useSites.js";

/*
 * What a module that keeps something of its own for a version needs besides
 * `readVersion`. None of it opens bytes. `documentKeys`, `versionsShown` and
 * the SQL check no access and answer with identities only: the module asks a
 * gate itself, and shows nobody what it gets before.
 */

/** Items for one `versionsShown`. */
export const VERSIONS_SHOWN_LIMIT = 500;

/**
 * Holds a version for a write of rows that belong to it, and answers as
 * `readVersion` for this person alone. All locks are shared: writes beside it
 * go on, while a removal, a further version, a purge or a change of what the
 * places' gates consult waits. A change before the locks were held is a 409
 * `operation_conflict`. The caller locks its own rows afterwards, and asks
 * once in a transaction.
 */
export async function lockVersionForUse(
  tx: Queryable, actor: FileActor, versionId: string, lockAccess: AccessLock, together?: GateClosure,
): Promise<ReadableVersion | null> {
  await lockForWrite(tx, {
    spaceId: actor.spaceId, userId: actor.userId, projects: [], chargedUserId: null, uses: [], reads: [versionId], source: together, changesEndpoints: false,
  }, lockAccess);
  return readVersion(tx, { ...actor, includeOversight: false }, versionId);
}

/** SQL: the file that a Source item shows now, or else the one it showed last. Taking a file away from an item does not part what was kept about both. */
const itemFileSql = (space: string, item: string): string =>
  `(SELECT u.file_id FROM file_uses u WHERE u.space_id = ${space} AND u.source_item_id = ${item} ORDER BY u.removed_at DESC NULLS FIRST, u.id DESC LIMIT 1)`;

/**
 * The file of a version, or the one a Source item shows now or showed last, with every Source
 * item that shows or ever showed it. Null for an item that never showed a file.
 */
export async function documentKeys(
  db: Queryable, spaceId: string, of: { version_id: string } | { source_item_id: string },
): Promise<{ file_id: string; source_item_ids: string[] } | null> {
  const named = "version_id" in of
    ? "SELECT file_id FROM file_versions WHERE space_id = $1 AND id = $2"
    : itemFileSql("$1", "$2");
  return (await db.query<{ file_id: string; source_item_ids: string[] }>(
    `SELECT f.id AS file_id, ARRAY(SELECT DISTINCT u.source_item_id FROM file_uses u
                                    WHERE u.file_id = f.id AND u.source_item_id IS NOT NULL ORDER BY 1) AS source_item_ids
       FROM files f WHERE f.id = (${named})`, [spaceId, "version_id" in of ? of.version_id : of.source_item_id])).rows[0] ?? null;
}

/** SQL: the file of the version or of the Source item, as `documentKeys` finds it. Null for neither. */
export const documentFileSql = (space: string, of: { version: string; item: string }): string =>
  `COALESCE((SELECT v.file_id FROM file_versions v WHERE v.space_id = ${space} AND v.id = ${of.version}),
            ${itemFileSql(space, of.item)})`;

/** SQL: the newest version of a file whose content was not purged, or null. */
export const newestVersionSql = (file: string): string =>
  `(SELECT v.id FROM file_versions v WHERE v.file_id = ${file} AND v.purged_at IS NULL ORDER BY v.ordinal DESC LIMIT 1)`;

/** The versions each of these Source items shows now, newest first, in one query that may span Spaces. An item without a file is left out. */
export async function versionsShown(
  db: Queryable, items: readonly { space_id: string; source_item_id: string }[],
): Promise<{ space_id: string; source_item_id: string; version_ids: string[] }[]> {
  if (!items.length) return [];
  if (items.length > VERSIONS_SHOWN_LIMIT) throw new Error(`At most ${VERSIONS_SHOWN_LIMIT} items at once`);
  return (await db.query<{ space_id: string; source_item_id: string; version_ids: string[] }>(
    `SELECT u.space_id, u.source_item_id, array_agg(v.id ORDER BY v.ordinal DESC) AS version_ids
       FROM (SELECT DISTINCT * FROM unnest($1::varchar[], $2::varchar[]) AS named(space_id, source_item_id)) item
       JOIN file_uses u ON u.space_id = item.space_id AND u.source_item_id = item.source_item_id AND u.removed_at IS NULL
       JOIN files f ON f.id = u.file_id AND f.trashed_at IS NULL
       JOIN file_versions v ON v.file_id = f.id AND v.ordinal >= u.first_ordinal AND v.purged_at IS NULL
      GROUP BY u.space_id, u.source_item_id`,
    [items.map((item) => item.space_id), items.map((item) => item.source_item_id)])).rows;
}
