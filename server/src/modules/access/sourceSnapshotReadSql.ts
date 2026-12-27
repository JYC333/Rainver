import { contentFullReadSql, sourceConnectionReaderConsentClause } from "./contentAccessSql.js";
import { rawOfTextLevelSql } from "./pdfTextReadSql.js";

/**
 * A retained Source snapshot read on its own, in full, by this reader (no oversight): its own read gate and level,
 * and, when it came through a connection, that connection live and still admitting the reader at the item's
 * delivery (the Reader's consent gate). The item it belongs to and its body Artifact keep their own gates; a
 * caller that delivers what a snapshot carries judges them too. A saved PDF's text also needs that PDF in full.
 */
export function sourceSnapshotFullReadClause(snapshotAlias: string, userParam: string): string {
  return `(
    ${contentFullReadSql("source_snapshot", snapshotAlias, userParam, { includeOversight: false })}
    AND ${rawOfTextLevelSql(snapshotAlias, userParam, { includeOversight: false })} = 2
    AND (
      ${snapshotAlias}.connection_id IS NULL
      OR EXISTS (
        SELECT 1 FROM source_connections snapshot_connection
          LEFT JOIN source_items snapshot_item ON snapshot_item.space_id = ${snapshotAlias}.space_id AND snapshot_item.id = ${snapshotAlias}.source_item_id
         WHERE snapshot_connection.space_id = ${snapshotAlias}.space_id
           AND snapshot_connection.id = ${snapshotAlias}.connection_id
           AND snapshot_connection.deleted_at IS NULL AND snapshot_connection.status <> 'archived'
           AND ${sourceConnectionReaderConsentClause("snapshot_connection", userParam, `COALESCE(snapshot_item.first_seen_at, ${snapshotAlias}.captured_at)`, { includeOversight: false })}
      )
    )
  )`;
}
