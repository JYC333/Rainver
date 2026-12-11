import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { readableObjectLineage } from "../retrieval/objectSourceConnections.js";
import type { ObjectRelationRow } from "./knowledgeRepositoryRows.js";

/**
 * Relation rows between two readable objects, as `identity` may read them now
 * (an item's or claim's relations, an object's backlinks). A Note end must
 * also pass its Source lineage, as the Note's own detail and links do, so a
 * relation is no back door to a Note its lineage hides. The relation's
 * `evidence_summary` (and its metadata) restates its ends and the claim or
 * object it was drawn from, so it shows only when the reader reads every one
 * of them in full, the whole Source lineage the relation carries
 * (`readableObjectLineage` on the `object_relation`: the source claim's
 * evidence, a source Note's captured text) and each end's own lineage, as
 * the model channel attributes it. The claim or object it was drawn from is
 * named only to a reader who may read it; otherwise its id is withheld.
 */
export async function readableRelationRows<Row extends ObjectRelationRow>(
  db: Queryable, identity: SpaceUserIdentity, rows: readonly Row[],
): Promise<Row[]> {
  if (!rows.length) return [];
  const named = (row: Row) => [row.from_object_id, row.to_object_id, row.source_claim_id, row.source_object_id]
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  const ids = [...new Set(rows.flatMap(named))];
  const levels = new Map((await db.query<{ id: string; level: string }>(
    `SELECT so.id, ${contentAccessLevelSql({ definition: contentResourceDefinition("space_object")!, alias: "so", userExpr: "$3" })} AS level
       FROM space_objects so
      WHERE so.space_id = $1 AND so.id = ANY($2::varchar[]) AND so.deleted_at IS NULL
        AND ${contentReadSql("space_object", "so", "$3")}`,
    [identity.spaceId, ids, identity.userId],
  )).rows.map(row => [row.id, row.level]));
  const notes = [...new Set(rows.flatMap(row => [
    ...(row.from_object_type === "note" ? [row.from_object_id] : []), ...(row.to_object_type === "note" ? [row.to_object_id] : []),
  ]))];
  const lineage = await sourceLineageReadableTargets(db, identity.spaceId, "note", notes, { viewerUserId: identity.userId });
  // The relation's own lineage (the claim or object it was drawn from) and each end's: a summary restates both ends.
  const drawnFrom = await readableObjectLineage(db, identity, [
    ...rows.map(row => ({ resource_type: "object_relation", id: row.id })),
    ...rows.flatMap(row => [row.from_object_id, row.to_object_id].map(id => ({ resource_type: "space_object", id }))),
  ]);
  return rows.flatMap(row => {
    const ends = [[row.from_object_id, row.from_object_type], [row.to_object_id, row.to_object_type]] as const;
    if (ends.some(([id, type]) => type === "note" && !lineage.has(id))) return [];
    const full = named(row).every(id => levels.get(id) === "full") && drawnFrom.has(`object_relation:${row.id}`)
      && ends.every(([id]) => drawnFrom.has(`space_object:${id}`));
    // The claim or object a relation was drawn from is named only when the reader may read it at all.
    const sourced = {
      ...row,
      source_claim_id: row.source_claim_id && levels.has(row.source_claim_id) ? row.source_claim_id : null,
      source_object_id: row.source_object_id && levels.has(row.source_object_id) ? row.source_object_id : null,
    };
    return [full ? sourced : { ...sourced, evidence_summary: null, metadata_json: null }];
  });
}
