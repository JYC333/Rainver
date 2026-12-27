import { registeredEntities } from "../ontology/entities.js";
import type { ReadObjectLineage } from "../retrieval/lineageReadTypes.js";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

export function itemHasInternalOriginSql(alias: string): string {
  return `(${alias}.source_object_type IS NOT NULL OR ${alias}.metadata_json->>'capture_method'='internal')`;
}

export function evidenceNeedsOriginCheckSql(alias: string): string {
  const ordinary = ["manual", "reader_annotation", "source_item", ...registeredEntities()
    .filter(entity => entity.rootEntity === "space_object")
    .map(entity => entity.entityType)].map(type => `'${type}'`).join(", ");
  return `(
    ${alias}.extraction_method='internal_normalization'
    OR ${alias}.source_object_type NOT IN (${ordinary})
    OR (${alias}.source_object_id IS NOT NULL AND ${alias}.source_object_type IS NULL)
    OR (${alias}.source_object_type NOT IN ('source_item', 'manual') AND nullif(trim(${alias}.source_object_id),'') IS NULL)
    OR EXISTS (
      SELECT 1 FROM source_items origin_item
       WHERE origin_item.space_id=${alias}.space_id
         AND origin_item.id IN (${alias}.source_item_id, ${alias}.origin_source_item_id)
         AND ${itemHasInternalOriginSql("origin_item")}
    )
  )`;
}

/** Excludes unreadable copies before counting or paging their results. */
export async function unreadableOriginCandidatesWith(
  readableObjectLineage: ReadObjectLineage,
  db: Queryable, identity: SpaceUserIdentity, type: "source_item" | "extracted_evidence", sql: string, params: unknown[],
): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(sql, params);
  return unreadableOriginCopiesWith(readableObjectLineage, db, identity, type, rows.map(row => row.id));
}

/**
 * Those of `ids` whose copied text the person does not read at its origins (`readableObjectLineage`). With
 * `includeOversight: false` each internal origin is judged as the person alone (`readableInternalOrigins`): what a
 * member's notice of the copy is judged by.
 */
export async function unreadableOriginCopiesWith(
  readableObjectLineage: ReadObjectLineage,
  db: Queryable, identity: SpaceUserIdentity, type: "source_item" | "extracted_evidence", ids: string[],
  options: { includeOversight?: boolean } = {},
): Promise<string[]> {
  if (!ids.length) return [];
  const readable = await readableObjectLineage(db, identity, ids.map(id => ({ resource_type: type, id })), options);
  return ids.filter(id => !readable.has(`${type}:${id}`));
}
