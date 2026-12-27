import type { Queryable } from "../routeUtils/common.js";
import { optionalObject } from "../routeUtils/values.js";

interface SourceConnectionIdRow {
  target_id: string;
  source_connection_id: string | null;
  pinned_connection_ids: unknown;
}

export function sourceConnectionIdsFromJson(value: unknown): string[] {
  return uniqueStrings(Array.isArray(value) ? value : []);
}

export function sourceConnectionIdsFromMetadata(value: unknown): string[] {
  const record = optionalObject(value);
  if (!record) return [];
  return uniqueStrings([
    stringValue(record.source_connection_id),
    ...(Array.isArray(record.source_connection_ids) ? record.source_connection_ids : []),
  ]);
}

export function sourceConnectionIdsFromSourceRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const record = optionalObject(entry);
    if (!record) continue;
    out.push(stringValue(record.source_connection_id));
    if (stringValue(record.source_type) === "source_connection") {
      out.push(stringValue(record.source_id));
    }
  }
  return uniqueStrings(out);
}

/** The provenance entries that carry an object's Source lineage (and so its Source policy). */
export const SOURCE_LINEAGE_PROVENANCE_TYPES = ["source_item", "source_snapshot", "extracted_evidence"] as const;

/**
 * `evidence_json` key of a lineage entry that pins the Source connections it was
 * derived under. The connection of a lineage entry is otherwise resolved live from
 * its Source item or snapshot, which `source.item.update` may rebind or clear; a
 * pinned connection keeps answering for the entry either way (the union applies).
 */
export const SOURCE_LINEAGE_READER_ARTIFACT_KEY = "reader_artifact_id";

export const SOURCE_LINEAGE_PINNED_CONNECTIONS_KEY = "source_connection_ids";

/**
 * The connections of each target's provenance lineage. A deleted Source item
 * or evidence row still answers for what was copied from it, so deleting it
 * never lifts its connection's policy from the derived text.
 */
export async function loadSourceConnectionIdsForTargets(
  db: Queryable,
  spaceId: string,
  targetType: string,
  targetIds: readonly string[],
): Promise<Map<string, string[]>> {
  const ids = uniqueStrings(targetIds);
  const out = new Map(ids.map((id) => [id, [] as string[]]));
  if (ids.length === 0) return out;
  const result = await db.query<SourceConnectionIdRow>(
    `SELECT pl.target_id,
            COALESCE(ii.connection_id, ss.connection_id, ii_ev.connection_id, ss_ev.connection_id) AS source_connection_id,
            pl.evidence_json->'${SOURCE_LINEAGE_PINNED_CONNECTIONS_KEY}' AS pinned_connection_ids
       FROM provenance_links pl
       LEFT JOIN source_items ii
         ON pl.source_type = 'source_item'
        AND ii.space_id = pl.space_id
        AND ii.id = pl.source_id
       LEFT JOIN source_snapshots ss
         ON pl.source_type = 'source_snapshot'
        AND ss.space_id = pl.space_id
        AND ss.id = pl.source_id
       LEFT JOIN extracted_evidence ev
         ON pl.source_type = 'extracted_evidence'
        AND ev.space_id = pl.space_id
        AND ev.id = pl.source_id
       LEFT JOIN source_items ii_ev
         ON ii_ev.space_id = ev.space_id
        AND ii_ev.id = COALESCE(ev.source_item_id, ev.origin_source_item_id)
       LEFT JOIN source_snapshots ss_ev
         ON ss_ev.space_id = ev.space_id
        AND ss_ev.id = ev.source_snapshot_id
      WHERE pl.space_id = $1
        AND pl.target_type = $2
        AND pl.target_id = ANY($3::varchar[])
        AND pl.source_type = ANY($4::varchar[])`,
    [spaceId, targetType, ids, [...SOURCE_LINEAGE_PROVENANCE_TYPES]],
  );
  for (const row of result.rows) {
    const current = out.get(row.target_id) ?? [];
    for (const sourceId of uniqueStrings([row.source_connection_id, ...sourceConnectionIdsFromJson(row.pinned_connection_ids)])) {
      if (!current.includes(sourceId)) current.push(sourceId);
    }
    out.set(row.target_id, current);
  }
  return out;
}

export function stringValue(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

export function stringArray(value: unknown): string[] {
  return uniqueStrings(Array.isArray(value) ? value : []);
}

export function uniqueStrings(values: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const value of values) {
    const normalized = stringValue(value);
    if (normalized && !out.includes(normalized)) out.push(normalized);
  }
  return out;
}
