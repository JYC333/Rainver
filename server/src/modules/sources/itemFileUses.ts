import { randomUUID } from "node:crypto";
import type { FileTarget } from "@rainver/protocol";
import { inheritContentAccessGrants } from "../access/contentAccessInheritance.js";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { sharedForGood } from "../contentAccess/sharedForGood.js";
import { restoreConflict, type FileActor, type FileUseWrites, type NewVersion } from "../files/index.js";
import { versionShownSql } from "../files/shownSql.js";
import { projectReaderFromSql, projectReaderPredicateSql } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";
import { ITEM_OWNER_SQL, manageableItems } from "./itemManagement.js";
import { currentPdfOriginal } from "./pdfOriginals.js";
import { reindexSourceItemAndEvidenceForRetrieval } from "./retrievalIndexing.js";
import { sourceItemFullContentReadClause, sourceItemReaderBodyReadClause, sourceSnapshotFullReadClause } from "./sourceItemAccess.js";

/*
 * What happens to a Source item when a file is placed at it, gets a further
 * version, goes to the recycle bin or comes back.
 */

/** The people who read a Project and cannot read this version in full at this item, each without oversight. */
export async function uncoveredItemReaders(db: Queryable, spaceId: string, itemId: string, versionId: string, projectId: string): Promise<string[]> {
  const user = "reader.id";
  return (await db.query<{ id: string }>(
    `SELECT reader.id ${projectReaderFromSql("$1", "reader", "reader_member")}
      WHERE ${projectReaderPredicateSql("$1", "$4", "reader")} AND NOT EXISTS (
        SELECT 1 FROM source_items item
          JOIN source_snapshots capture ON capture.space_id = item.space_id AND capture.source_item_id = item.id AND capture.snapshot_type = 'raw'
          JOIN artifacts original ON original.space_id = capture.space_id AND original.id = capture.artifact_id AND original.file_version_id = $3
         WHERE item.space_id = $1 AND item.id = $2 AND item.deleted_at IS NULL
           AND ${versionShownSql("source_item", "item.id", "original.file_version_id")}
           AND ${sourceItemFullContentReadClause("item", user)}
           AND ${sourceSnapshotFullReadClause("capture", user)}
           AND ${contentFullReadSql("artifact", "original", user, { includeOversight: false })})
      ORDER BY reader.id`, [spaceId, itemId, versionId, projectId])).rows.map((row) => row.id);
}

/** `FileUseSite.sharedForGood`: the item, the capture of the version and its Artifact all are. */
export async function itemsSharedForGood(
  db: Queryable, spaceId: string, shown: readonly { endpointId: string; versionId: string }[], projectId: string,
): Promise<string[]> {
  if (!shown.length) return [];
  const { rows } = await db.query<{ item: string; version: string; capture: string; original: string }>(
    `SELECT item.id AS item, shown.version_id AS version, capture.id AS capture, original.id AS original
       FROM unnest($2::varchar[], $3::varchar[]) AS shown(item_id, version_id)
       JOIN source_items item ON item.space_id = $1 AND item.id = shown.item_id
       JOIN source_snapshots capture ON capture.space_id = item.space_id AND capture.source_item_id = item.id AND capture.snapshot_type = 'raw'
       JOIN artifacts original ON original.space_id = capture.space_id AND original.id = capture.artifact_id AND original.file_version_id = shown.version_id
      WHERE ${versionShownSql("source_item", "item.id", "original.file_version_id")}
        -- A copy of this Artifact opens it for nobody (\`sourceDerivedArtifactOriginLevelSql\`), so who joins later would not read it.
        AND (item.source_object_type, item.source_object_id) IS DISTINCT FROM ('artifact', original.id)`,
    [spaceId, shown.map((each) => each.endpointId), shown.map((each) => each.versionId)]);
  const items = await sharedForGood(db, spaceId, projectId, "source_item", rows.map((row) => row.item));
  const captures = await sharedForGood(db, spaceId, projectId, "source_snapshot", rows.map((row) => row.capture));
  const originals = await sharedForGood(db, spaceId, projectId, "original", rows.map((row) => row.original));
  return [...new Set(rows.flatMap((row) => items.has(row.item) && captures.has(row.capture) && originals.has(row.original) ? [`${row.item}:${row.version}`] : []))];
}

/**
 * Who will read a further version at these items. `captureVersion` gives it the item's own visibility, level, grants and
 * connection, so the item's gate decides alone; an earlier capture can be narrower and says nothing of the next one.
 * Grants go along only with an item for selected people. One that is shared in summary can still hold a full grant, whose
 * person is named here and will not read the new version: deliberate, as it can only refuse a share too many.
 */
export async function newVersionItemReaders(db: Queryable, spaceId: string, itemIds: readonly string[]): Promise<string[]> {
  return (await db.query<{ user_id: string }>(
    `SELECT member.user_id FROM space_memberships member
      WHERE member.space_id = $1 AND member.status = 'active' AND EXISTS (
        SELECT 1 FROM source_items item WHERE item.space_id = $1 AND item.id = ANY($2::varchar[]) AND item.deleted_at IS NULL
           AND ${sourceItemReaderBodyReadClause("item", "member.user_id")})`, [spaceId, itemIds])).rows.map((row) => row.user_id);
}

/** Whose the item is, and whether it has a source that the server may fetch its original from again. */
const itemOwner = async (db: Queryable, spaceId: string, itemId: string) => (await db.query<{ owner_user_id: string | null; fetched: boolean }>(
  `SELECT ${ITEM_OWNER_SQL} AS owner_user_id,
          item.connection_id IS NOT NULL OR item.source_uri IS NOT NULL OR item.canonical_uri IS NOT NULL AS fetched
     FROM source_items item LEFT JOIN source_connections source ON source.space_id = item.space_id AND source.id = item.connection_id
    WHERE item.space_id = $1 AND item.id = $2`, [spaceId, itemId])).rows[0];

/** Records a stored PDF as a raw capture of the item, read by whom the item is read by. Returns its Artifact and snapshot. */
async function captureVersion(tx: Queryable, spaceId: string, itemId: string, version: NewVersion): Promise<{ artifactId: string; snapshotId: string }> {
  const artifactId = randomUUID(), snapshotId = randomUUID(), at = new Date().toISOString();
  const { rows: [item] } = await tx.query<{ visibility: string }>(
    `WITH item AS (SELECT * FROM source_items WHERE space_id = $2 AND id = $3), original AS (
       INSERT INTO artifacts (id, space_id, artifact_type, title, mime_type, exportable, export_formats_json, canonical_format, preview,
                              created_at, updated_at, visibility, access_level, owner_user_id, trust_level, project_id, file_version_id)
       SELECT $1, space_id, 'source_raw_snapshot', left(title, 512), $4, false, '["pdf"]'::jsonb, 'pdf', false,
              $5, $5, visibility, access_level, owner_user_id, 'medium', project_id, $6 FROM item)
     SELECT visibility FROM item`,
    [artifactId, spaceId, itemId, version.media_type, at, version.version_id]);
  // Captures order by this time, also several of one transaction.
  await tx.query(
    `INSERT INTO source_snapshots (id, space_id, project_id, source_item_id, connection_id, snapshot_type, artifact_id, content_hash, source_uri,
                                   capture_method, trust_level, metadata_json, captured_at, created_at, updated_at, owner_user_id, visibility, access_level)
     SELECT $1, space_id, project_id, id, connection_id, 'raw', $4, $5, source_uri, 'manual', 'normal', '{"capture": "file"}'::jsonb,
            clock_timestamp(), $6, $6, owner_user_id, visibility, access_level
       FROM source_items WHERE space_id = $2 AND id = $3`,
    [snapshotId, spaceId, itemId, artifactId, version.sha256, at]);
  if (item?.visibility === "selected_users") {
    for (const [type, id] of [["artifact", artifactId], ["source_snapshot", snapshotId]] as const) {
      await inheritContentAccessGrants(tx, {
        spaceId, sourceResourceType: "source_item", sourceResourceId: itemId, targetResourceType: type, targetResourceId: id, inheritedAt: at,
      });
    }
  }
  return { artifactId, snapshotId };
}

/** The search projection is derived and can be rebuilt, so its failure fails no change of a file. */
async function reindex(tx: Queryable, spaceId: string, itemId: string, trigger: string): Promise<void> {
  await tx.query("SAVEPOINT item_file_reindex");
  try {
    await reindexSourceItemAndEvidenceForRetrieval(tx, { spaceId, itemId, trigger });
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT item_file_reindex");
    process.stderr.write(`[source.retrieval] item ${itemId} reindex failed: ${String((error as Error)?.message ?? error)}\n`);
  }
  await tx.query("RELEASE SAVEPOINT item_file_reindex");
}

async function attach(tx: Queryable, actor: FileActor, target: FileTarget, version: NewVersion): Promise<{ endpointId: string }> {
  if (target.kind !== "reading") throw new Error("A Source item shows files in Reading");
  const id = randomUUID(), at = new Date().toISOString();
  const visibility = target.project_id === null ? "private" : target.visibility;
  await tx.query(
    `INSERT INTO source_items (id, space_id, project_id, item_type, title, created_by_user_id, owner_user_id, visibility, access_level,
                               content_state, retention_policy, content_hash, metadata_json, first_seen_at, last_seen_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'file', left($4, 1024), $5, $5, $6, 'full', 'snapshot_saved', 'full_snapshot', $7, $8::jsonb, $9, $9, $9, $9)`,
    [id, actor.spaceId, target.project_id, version.title ?? version.file_name, actor.userId, visibility, version.sha256,
      JSON.stringify({ created_by: "file_upload", content_type: version.media_type }), at]);
  const { artifactId } = await captureVersion(tx, actor.spaceId, id, version);
  await tx.query("UPDATE source_items SET raw_artifact_id = $3 WHERE space_id = $1 AND id = $2", [actor.spaceId, id, artifactId]);
  await reindex(tx, actor.spaceId, id, "source_file_added");
  return { endpointId: id };
}

async function versionAdded(tx: Queryable, actor: FileActor, itemId: string, version: NewVersion): Promise<void> {
  const { artifactId, snapshotId } = await captureVersion(tx, actor.spaceId, itemId, version);
  // As a fetched version: the item moves on unless a later capture stands, and text of an older version stays that version's.
  const current = (await currentPdfOriginal(tx, actor.spaceId, itemId))?.snapshot_id === snapshotId;
  await tx.query(
    `UPDATE source_items
        SET raw_artifact_id = CASE WHEN $3::boolean THEN $4 ELSE raw_artifact_id END,
            content_state = CASE WHEN extracted_artifact_id IS NULL THEN 'snapshot_saved' ELSE 'content_saved' END,
            content_hash = CASE WHEN $3::boolean AND extracted_artifact_id IS NULL THEN $5 ELSE content_hash END, updated_at = now()
      WHERE space_id = $1 AND id = $2`,
    [actor.spaceId, itemId, current, artifactId, version.sha256]);
  await reindex(tx, actor.spaceId, itemId, "source_file_version");
}

/** What an item from a connection still shows: the newest capture that was not removed. Without one it is a link with whatever text it has. */
const settleItem = (tx: Queryable, spaceId: string, itemId: string) => tx.query(
  `UPDATE source_items item
      SET raw_artifact_id = shown.artifact_id,
          content_state = CASE WHEN item.extracted_artifact_id IS NOT NULL THEN 'content_saved' WHEN shown.artifact_id IS NOT NULL THEN 'snapshot_saved' ELSE 'metadata_only' END,
          updated_at = now()
     FROM (SELECT (SELECT s.artifact_id FROM source_snapshots s JOIN artifacts a ON a.space_id = s.space_id AND a.id = s.artifact_id
                    WHERE s.space_id = $1 AND s.source_item_id = $2 AND s.snapshot_type = 'raw'
                      AND (a.file_version_id IS NULL OR ${versionShownSql("source_item", "s.source_item_id", "a.file_version_id")})
                    ORDER BY s.captured_at DESC, s.id DESC LIMIT 1) AS artifact_id) shown
    WHERE item.space_id = $1 AND item.id = $2`, [spaceId, itemId]);

/** An item of its own goes with its file and its annotations with it. One that a connection delivered stays as a link: the next scan would bring it back. */
async function detach(tx: Queryable, actor: FileActor, itemId: string): Promise<void> {
  const { rowCount } = await tx.query(
    "UPDATE source_items SET deleted_at = now(), updated_at = now() WHERE space_id = $1 AND id = $2 AND connection_id IS NULL AND deleted_at IS NULL", [actor.spaceId, itemId]);
  if (!rowCount) await settleItem(tx, actor.spaceId, itemId);
  await reindex(tx, actor.spaceId, itemId, "source_file_removed");
}

async function restore(tx: Queryable, actor: FileActor, itemId: string): Promise<void> {
  const { rows: [item] } = await tx.query<{ deleted: boolean }>("SELECT deleted_at IS NOT NULL AS deleted FROM source_items WHERE space_id = $1 AND id = $2", [actor.spaceId, itemId]);
  if (item?.deleted) {
    // The address may have been saved again meanwhile; an active one is unique per person or Project.
    const { rows: [newer] } = await tx.query<{ id: string; readable: boolean }>(
      `SELECT other.id, ${sourceItemFullContentReadClause("other", "$3")} AS readable
         FROM source_items item JOIN source_items other ON other.space_id = item.space_id AND other.id <> item.id AND other.deleted_at IS NULL
          AND other.project_id IS NOT DISTINCT FROM item.project_id AND (item.project_id IS NOT NULL OR other.owner_user_id IS NOT DISTINCT FROM item.owner_user_id)
          AND (other.canonical_uri = item.canonical_uri OR other.source_uri = item.source_uri)
        WHERE item.space_id = $1 AND item.id = $2 LIMIT 1`, [actor.spaceId, itemId, actor.userId]);
    if (newer) throw restoreConflict(newer.readable ? { kind: "source_item", id: newer.id } : null);
    try {
      await tx.query("UPDATE source_items SET deleted_at = NULL, updated_at = now() WHERE space_id = $1 AND id = $2", [actor.spaceId, itemId]);
    } catch (error) {
      throw (error as { code?: string }).code === "23505" ? restoreConflict(null) : error;
    }
  } else await settleItem(tx, actor.spaceId, itemId);
  await reindex(tx, actor.spaceId, itemId, "source_file_restored");
}

export const itemFileWrites: FileUseWrites = {
  manageable: manageableItems, attach, versionAdded, detach, restore,
  isOwn: async (db, actor, itemId) => (await itemOwner(db, actor.spaceId, itemId))?.owner_user_id === actor.userId,
  // An uploaded item has none of these and is never given one.
  isFetched: async (db, spaceId, itemId) => (await itemOwner(db, spaceId, itemId))?.fetched ?? true,
};
