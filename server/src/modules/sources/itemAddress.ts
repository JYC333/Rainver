import { sharedForGood } from "../contentAccess/sharedForGood.js";
import type { Queryable } from "../routeUtils/common.js";
import { projectMaterialRowsSql } from "./readingMaterial.js";
import { sourceItemFullContentReadClause } from "./sourceItemAccess.js";

/**
 * Who may be shown what lies at an address because a Source item has exactly that address: `person` when this person reads
 * such an item in full, `project` when it is also shared material of the Project and shared with it for good
 * (`sharedForGood`), so that who joins later may know it too, null when there is none. Items are looked for among the material of the Project, or without one among what belongs to no Project. An address that only resembles
 * the item's, such as one with another query, is a different address.
 */
export async function addressOfReadableItem(
  db: Queryable, reader: { spaceId: string; userId: string }, projectId: string | null, address: string,
): Promise<"person" | "project" | null> {
  const spelled = [...new Set([address, ...(URL.canParse(address) ? [new URL(address).href] : [])])];
  // The person's own private link makes an item material for them alone.
  const everybodys = projectId === null ? "false" : `si.id IN (SELECT source_item_id FROM (${projectMaterialRowsSql("$1", "$4")}) shared_material)`;
  const { rows } = await db.query<{ id: string; everybodys: boolean }>(
    `SELECT si.id, ${everybodys} AS everybodys FROM source_items si
      WHERE si.space_id = $1 AND si.deleted_at IS NULL AND (si.source_uri = ANY($3::text[]) OR si.canonical_uri = ANY($3::text[]))
        AND ${projectId === null ? "si.project_id IS NULL AND $4::varchar IS NULL" : `si.id IN (SELECT source_item_id FROM (${projectMaterialRowsSql("$1", "$4", "$2")}) material)`}
        AND ${sourceItemFullContentReadClause("si", "$2")}`,
    [reader.spaceId, reader.userId, spelled, projectId]);
  const shared = projectId !== null && (await sharedForGood(db, reader.spaceId, projectId, "source_item", rows.flatMap((row) => row.everybodys ? [row.id] : []))).size > 0;
  return shared ? "project" : rows.length ? "person" : null;
}
