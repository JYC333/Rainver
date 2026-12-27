import { projectNotePropertyValues } from "./notePropertyReferences.js";
import type { NoteType, StoredNoteProperty, OfflineNoteMetadata } from "@rainver/protocol";
import type { Queryable, SpaceUserIdentity } from "../routeUtils/common.js";

/** Called after a full Note read. Linked Note targets stay separate reads,
 * each with its own audience and lifetime. */
export async function readNoteMetadataProjection(db: Queryable, identity: SpaceUserIdentity, id: string, readTargets?: (values: Record<string, StoredNoteProperty>) => Promise<Map<string, string>>): Promise<OfflineNoteMetadata | null> {
  const row = (await db.query<{
    note_type_id: string | null; properties: NoteType["properties"] | null;
    property_values: Record<string, StoredNoteProperty>;
    type_name: string | null; type_name_zh: string | null; revision: number; type_revision: number | null;
  }>(`SELECT n.note_type_id,n.property_values,ty.properties,ty.name AS type_name,ty.name_zh AS type_name_zh,
      n.metadata_revision AS revision,ty.revision AS type_revision
    FROM notes n LEFT JOIN note_types ty ON ty.id=n.note_type_id AND ty.space_id=n.space_id
    WHERE n.space_id=$1 AND n.object_id=$2`, [identity.spaceId, id])).rows[0];
  if (!row) return null;
  const targets = await readTargets?.(row.property_values) ?? new Map<string, string>();
  const values = projectNotePropertyValues(row.property_values, targets, false);
  const tags = (await db.query<OfflineNoteMetadata["tags"][number]>(`SELECT tag,from_body,manual FROM note_tags
    WHERE space_id=$1 AND note_id=$2 ORDER BY tag LIMIT 100`, [identity.spaceId, id])).rows;
  return { type_id: row.note_type_id, type_name: row.type_name, type_name_zh: row.type_name_zh,
    revision: row.revision, type_revision: row.type_revision ?? 0, properties: row.properties ?? [], values, tags };
}
