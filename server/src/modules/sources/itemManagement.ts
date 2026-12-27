import type { ItemDeletion } from "@rainver/protocol";
import type { FileActor } from "../files/index.js";
import { holdsFileSql } from "../files/shownSql.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { projectOwnerLevelSql } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";
import { sourceItemFullContentReadClause } from "./sourceItemAccess.js";

/*
 * Who may manage a Source item, and which of the items in a list that lets them delete. Only reads, for lists and
 * gates alike; the writes are in `itemFileUses.ts` and `itemDeletionOperations.ts`.
 */

/** Whose `item` is, with `source` its connection. */
export const ITEM_OWNER_SQL = "COALESCE(item.owner_user_id, item.created_by_user_id, source.owner_user_id)";

/**
 * The owner of a personal item. In a Project whoever added it while they read
 * the Project, or a Project owner who can read it in full themselves; an item
 * that was deleted is judged as if it were there.
 */
export async function manageableItems(db: Queryable, actor: FileActor, itemIds: readonly string[]): Promise<string[]> {
  return (await db.query<{ id: string }>(
    `SELECT item.id
       FROM (SELECT (jsonb_populate_record(stored, '{"deleted_at": null}')).* FROM source_items stored WHERE stored.space_id = $1 AND stored.id = ANY($2::varchar[])) item
       LEFT JOIN source_connections source ON source.space_id = item.space_id AND source.id = item.connection_id
      WHERE (item.project_id IS NULL OR ${projectReadAccessSql("item.space_id", "item.project_id", "$3")})
        AND (${ITEM_OWNER_SQL} = $3 OR (item.project_id IS NOT NULL AND ${projectOwnerLevelSql("item.space_id", "item.project_id", "$3")}
          AND ${sourceItemFullContentReadClause("item", "$3")}))`, [actor.spaceId, itemIds, actor.userId])).rows.map((row) => row.id);
}

/**
 * Those of the items that this person may delete from a list, with how: one with a file goes to the recycle bin with it
 * (`file.use.remove`), a saved page has none and is only taken away (`source.item.remove`). Only what somebody added by
 * hand is among them. What a Source delivered would come back with its next scan, so a person sets it aside. Deleted
 * items are answered for as if they were there.
 */
export async function deletableItems(db: Queryable, actor: FileActor, itemIds: readonly string[]): Promise<Map<string, ItemDeletion>> {
  if (!itemIds.length) return new Map();
  const { rows } = await db.query<{ id: string; kind: ItemDeletion["kind"]; project_name: string | null }>(
    `SELECT added.id, added.kind, project.name AS project_name
       FROM (SELECT item.id, item.space_id, item.project_id,
                    CASE WHEN ${holdsFileSql("source_item", "item.id")} THEN 'file' WHEN item.metadata_json->>'created_by' = 'manual_url' THEN 'page' END AS kind
               FROM source_items item
              WHERE item.space_id = $1 AND item.id = ANY($2::varchar[]) AND item.connection_id IS NULL
                AND item.metadata_json->>'created_by' IN ('file_upload', 'manual_url')) added
       LEFT JOIN projects project ON project.space_id = added.space_id AND project.id = added.project_id
      WHERE added.kind IS NOT NULL`, [actor.spaceId, itemIds]);
  if (!rows.length) return new Map();
  const manageable = new Set(await manageableItems(db, actor, rows.map((row) => row.id)));
  return new Map(rows.filter((row) => manageable.has(row.id)).map(({ id, ...deletion }) => [id, deletion]));
}
