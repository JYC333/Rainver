import { itemGenerationSql } from "../access/contentGenerationSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { researchReportSources } from "./researchReportCitations.js";
export { researchReportSources, type ResearchReportSources } from "./researchReportCitations.js";

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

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
export async function researchReportSourcesHeldWith(
  directContentRootGrants: typeof import("../agents/directContentRoots.js").directContentRootGrants,
  db: Queryable, spaceId: string, userId: string, operationIds: readonly string[],
): Promise<{ full: boolean; generation: string[] }> {
  const cited = [...(await researchReportSources(db, spaceId, operationIds)).values()];
  const items = sorted(cited.flatMap(entry => entry.items)), evidence = sorted(cited.flatMap(entry => entry.evidence));
  if (!items.length && !evidence.length) return { full: true, generation: [] };
  const { sourceItemFullContentReadClause } = await import("../sources/sourceItemAccess.js");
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
