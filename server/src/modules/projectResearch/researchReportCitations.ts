import type { Queryable } from "../routeUtils/common.js";
import { researchReportReferences } from "./reportReferenceResolver.js";

/** What the persisted reports of one research Operation cite. */
export interface ResearchReportSources { items: string[]; evidence: string[] }

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * The Source items and extracted evidence every persisted report of these research Operations cites, by Operation id:
 * each reference of its `findings`, `sources` and `ideas` (`researchReportReferences`, the parse the report's own
 * References panel resolves) naming a `source_item_id` or an `evidence_id`. A report body can cite a Source its
 * Operation's own records name nowhere else (`progress_json.source_item_ids`, the call's channels and inputs), so the
 * Research result egress (`assertResearchResultRunEgress`) and every Artifact lineage of a Research output
 * (`researchOriginLineage`) read the citations through this one function. Every report of the Operation is read, the
 * Operation's earlier syntheses too: what any of them cited may be in an output of the Operation. An Operation with no
 * report is absent.
 */
export async function researchReportSources(
  db: Queryable, spaceId: string, operationIds: readonly string[],
): Promise<Map<string, ResearchReportSources>> {
  const wanted = sorted(operationIds);
  const out = new Map<string, ResearchReportSources>();
  if (!wanted.length) return out;
  const { rows } = await db.query<{ operation_id: string; findings: unknown; sources: unknown; ideas: unknown }>(
    `SELECT operation_id, content_json->'findings' AS findings, content_json->'sources' AS sources, content_json->'ideas' AS ideas
       FROM project_research_reports WHERE space_id=$1 AND operation_id=ANY($2::varchar[]) ORDER BY operation_id, created_at, id`,
    [spaceId, wanted]);
  const named = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  const found = new Map<string, { items: Set<string>; evidence: Set<string> }>();
  for (const row of rows) {
    const entry = found.get(row.operation_id) ?? { items: new Set<string>(), evidence: new Set<string>() };
    for (const ref of researchReportReferences({ findings: row.findings, sources: row.sources, ideas: row.ideas })) {
      if (named(ref.source_item_id)) entry.items.add(ref.source_item_id);
      if (named(ref.evidence_id)) entry.evidence.add(ref.evidence_id);
    }
    found.set(row.operation_id, entry);
  }
  for (const [operation, entry] of found) out.set(operation, { items: sorted(entry.items), evidence: sorted(entry.evidence) });
  return out;
}
