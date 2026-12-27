import { contentReferenceReadSql } from "../access/contentAccessSql.js";

/** Jobs expose content-bearing metadata, so every named parent must still grant full access. */
export function sourceJobReadableClause(alias: string, userParam: string, includeOversight = true): string {
  return `(
    (${alias}.source_item_id IS NOT NULL OR ${alias}.connection_id IS NOT NULL)
    AND (NOT COALESCE(${alias}.metadata_json ? 'deep_project',false)
      OR ${alias}.metadata_json->>'user_id' = ${userParam})
    AND (${alias}.source_item_id IS NULL OR EXISTS (SELECT 1 FROM access_source_item(${userParam}, ${alias}.space_id, ${alias}.source_item_id, true, ${includeOversight})))
    AND (${alias}.connection_id IS NULL OR EXISTS (
      SELECT 1 FROM source_connections job_connection
       WHERE job_connection.space_id = ${alias}.space_id AND job_connection.id = ${alias}.connection_id
         AND job_connection.deleted_at IS NULL AND job_connection.status <> 'archived'
         AND ${contentReferenceReadSql("source_connection", "job_connection", userParam, { includeOversight, requireFull: true })}
    ))
  )`;
}
