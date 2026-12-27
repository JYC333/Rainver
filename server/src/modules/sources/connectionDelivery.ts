import type { Queryable } from "../routeUtils/common.js";

/**
 * Whether a Source connection delivered any of this: the item, one of its
 * captures or texts, or a version of a file, also one that this version was
 * copied from. Whichever row carries the connection, and whatever became of it
 * since, its content is not the person's to share. The versions that an item
 * shows are asked about with it. Checks no access and names nothing.
 */
export async function deliveredByConnection(db: Queryable, spaceId: string, of: { source_item_id: string } | { version_id: string }): Promise<boolean> {
  const item = "source_item_id" in of ? of.source_item_id : null, version = "version_id" in of ? of.version_id : null;
  return (await db.query(
    `WITH RECURSIVE content AS (
       SELECT id, origin_version_id FROM file_versions
        WHERE space_id = $1 AND (id = $3 OR id IN (SELECT a.file_version_id FROM source_snapshots s JOIN artifacts a ON a.space_id = s.space_id AND a.id = s.artifact_id
                                                    WHERE s.space_id = $1 AND s.source_item_id = $2 AND a.file_version_id IS NOT NULL))
       UNION SELECT origin.id, origin.origin_version_id FROM content JOIN file_versions origin ON origin.id = content.origin_version_id)
     SELECT 1 FROM source_items WHERE space_id = $1 AND id = $2 AND connection_id IS NOT NULL
     UNION ALL SELECT 1 FROM source_snapshots WHERE space_id = $1 AND source_item_id = $2 AND connection_id IS NOT NULL
     UNION ALL SELECT 1 FROM content JOIN artifacts a ON a.file_version_id = content.id
       JOIN source_snapshots s ON s.space_id = a.space_id AND s.artifact_id = a.id LEFT JOIN source_items i ON i.space_id = s.space_id AND i.id = s.source_item_id
      WHERE s.connection_id IS NOT NULL OR i.connection_id IS NOT NULL
     LIMIT 1`, [spaceId, item, version])).rows.length > 0;
}
