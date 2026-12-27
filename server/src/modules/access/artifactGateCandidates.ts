import { hasResearchOriginSql } from './researchArtifactOriginSql.js';
import { releaseGatedArtifactType } from '../retrieval/artifactDependencies.js';
import type { Queryable } from '../routeUtils/common.js';

interface ArtifactLineageRow {
  id: string;
  metadata_json: unknown;
  has_lineage_edge?: unknown;
}

export const SOURCE_DERIVED_ARTIFACT_TYPES = ["source_reader_document", "source_raw_snapshot"] as const;

/** Whether an Artifact has a Source lineage edge: its own provenance, or a Source item whose summary it is. */
export function hasLineageEdgeSql(artifact: string): string {
  return `(EXISTS (SELECT 1 FROM provenance_links lineage_edge
                    WHERE lineage_edge.space_id = ${artifact}.space_id AND lineage_edge.target_type = 'artifact' AND lineage_edge.target_id = ${artifact}.id)
        OR EXISTS (SELECT 1 FROM source_items lineage_item
                    WHERE lineage_item.space_id = ${artifact}.space_id AND lineage_item.summary_artifact_id = ${artifact}.id))`;
}

/** Metadata keys through which an Artifact names Source content it restates (`artifactMetadataLineage`). */
const SOURCE_LINEAGE_METADATA_KEYS = [
  "source_connection_id", "source_connection_ids", "deep_read", "reading_history_refs", "source_item_id",
  "input_item_ids", "input_evidence_ids", "retrieval_context_refs", "project_summary_bindings",
] as const;

/** Whether an Artifact carries Source lineage: provenance, a Source item's summary, or metadata naming Sources. */
export async function carriesSourceLineage(db: Queryable, spaceId: string, row: ArtifactLineageRow): Promise<boolean> {
  const metadata = row.metadata_json;
  if (metadata && typeof metadata === "object" && !Array.isArray(metadata)
    && SOURCE_LINEAGE_METADATA_KEYS.some(key => Object.hasOwn(metadata, key))) return true;
  // A list read computes the edge with its page (`hasLineageEdgeSql`).
  const listed = row.has_lineage_edge;
  if (typeof listed === "boolean") return listed;
  const found = await db.query(
    `SELECT 1 FROM provenance_links WHERE space_id=$1 AND target_type='artifact' AND target_id=$2
     UNION ALL SELECT 1 FROM source_items WHERE space_id=$1 AND summary_artifact_id=$2 LIMIT 1`,
    [spaceId, row.id],
  );
  return found.rows.length > 0;
}

export const sourcePostProcessingOutput = (row: ArtifactLineageRow) => {
  const metadata = row.metadata_json;
  return !!metadata && typeof metadata === "object" && (metadata as Record<string, unknown>).generated_by === "source_post_processing";
};

/**
 * Those of these Artifacts that something besides Project, folder, visibility and level decides about, now or later: the Room
 * of the Run that made it, the Source whose text or capture it is, the Sources or the research call it restates, or the
 * release gate of its type.
 *
 * `asOriginals`: they are the raw captures of Source items, whose caller asks the item and the capture themselves. Being that
 * is then no further gate, neither by type nor by the rows that say so; everything else is.
 */
export async function artifactsWithFurtherGate(
  db: Queryable, spaceId: string, artifactIds: readonly string[], options: { asOriginals?: boolean } = {},
): Promise<Set<string>> {
  if (!artifactIds.length) return new Set();
  const { rows } = await db.query<ArtifactLineageRow & { artifact_type: string; gated: boolean }>(
    `SELECT a.id, a.artifact_type, a.metadata_json, ${hasLineageEdgeSql("a")} AS has_lineage_edge,
            ${hasResearchOriginSql("a")} OR a.metadata_json->>'reading_role' = 'analysis' OR a.artifact_type = ANY($3::varchar[])
            OR EXISTS (SELECT 1 FROM source_snapshots capture WHERE capture.space_id = a.space_id AND capture.artifact_id = a.id AND NOT ($4::boolean AND capture.snapshot_type = 'raw'))
            OR EXISTS (SELECT 1 FROM source_items item WHERE item.space_id = a.space_id AND (item.extracted_artifact_id = a.id OR (item.raw_artifact_id = a.id AND NOT $4::boolean)))
            OR EXISTS (
              SELECT 1 FROM runs made LEFT JOIN agent_run_groups run_group ON run_group.id = made.run_group_id AND run_group.space_id = made.space_id
                LEFT JOIN sessions conversation ON conversation.id = made.session_id AND conversation.space_id = made.space_id
               WHERE made.id = a.run_id AND made.space_id = a.space_id AND COALESCE(run_group.room_id, conversation.room_id) IS NOT NULL) AS gated
       FROM artifacts a WHERE a.space_id = $1 AND a.id = ANY($2::varchar[])`, [spaceId, artifactIds, SOURCE_DERIVED_ARTIFACT_TYPES.filter((type) => !options.asOriginals || type !== "source_raw_snapshot"), options.asOriginals === true]);
  const gated = new Set<string>();
  for (const row of rows) {
    if (row.gated || releaseGatedArtifactType(row.artifact_type) || sourcePostProcessingOutput(row) || await carriesSourceLineage(db, spaceId, row)) gated.add(row.id);
  }
  return gated;
}
