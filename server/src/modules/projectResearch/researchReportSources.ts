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

/**
 * The person's own hold on what research Operations' persisted reports cite (`researchReportSources`), as the
 * unsupervised Research gate judges it: each cited Source item read in full as the person alone
 * (`sourceItemFullContentReadClause`, as the call's own `progress_json.source_item_ids`), and each cited evidence row
 * through its own formal detail gate in full (`directContentRootGrants`: the row's ACL without oversight, and the Source
 * item, origin item, snapshot and Space object its text was derived from, each read in full, with its copies' origins).
 * `generation` names each at the generation that gate pins (the item's `itemGenerationSql`, the evidence row's and every
 * source it carries), so a citation revoked and granted again — with no read in between — gives another value. Read
 * unlocked: the release holds these rows first (`researchSourceHolds`) and judges them again in the same snapshot.
 */
export async function researchReportSourcesHeld(
  db: Queryable, spaceId: string, userId: string, operationIds: readonly string[],
): Promise<{ full: boolean; generation: string[] }> {
  const cited = [...(await researchReportSources(db, spaceId, operationIds)).values()];
  const items = sorted(cited.flatMap(entry => entry.items)), evidence = sorted(cited.flatMap(entry => entry.evidence));
  if (!items.length && !evidence.length) return { full: true, generation: [] };
  const { sourceItemFullContentReadClause } = await import("../sources/sourceItemAccess.js");
  const { directContentRootGrants, itemGenerationSql } = await import("../agents/directContentRoots.js");
  const readItems = items.length ? new Map((await db.query<{ id: string; full: boolean; generation: string }>(
    `SELECT i.id, ${sourceItemFullContentReadClause("i", "$3")} AS full, ${itemGenerationSql("i")} AS generation
       FROM source_items i WHERE i.space_id=$1 AND i.id=ANY($2::varchar[]) AND i.deleted_at IS NULL`,
    [spaceId, items, userId])).rows.map(row => [row.id, row])) : new Map<string, { full: boolean; generation: string }>();
  const readEvidence = await directContentRootGrants(db, spaceId, userId, "extracted_evidence", evidence, false);
  const full = items.every(id => readItems.get(id)?.full === true) && evidence.every(id => readEvidence.get(id)?.level === "full");
  return {
    full,
    generation: [
      ...items.map(id => `report-item:${id}@${readItems.get(id)?.generation ?? "-"}`),
      ...evidence.map(id => `report-evidence:${id}@${readEvidence.get(id)?.level ?? "-"}:${readEvidence.get(id)?.generation ?? "-"}`),
    ],
  };
}
