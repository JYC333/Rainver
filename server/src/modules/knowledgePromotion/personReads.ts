import { requiredString, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { ownGatedSummary, personReadEntry, pointersOf, projectParam } from "../systemActions/personReadEntry.js";
import { KnowledgePromotionCandidateService, reviewSummary, type ReviewSummary } from "./candidateService.js";

/** The model path's own fields naming the Knowledge items its `no_impact` counts and their sources (`modelPage`); never delivered. */
const COUNTED_ITEMS = "no_impact_items";
const COUNTED_SOURCES = "no_impact_sources";

type ModelSummary = ReviewSummary & {
  [COUNTED_ITEMS]: Array<{ id: string; results: number }>;
  [COUNTED_SOURCES]: Array<{ id: string }>;
};

/**
 * How many of one Project's Knowledge changes await review
 * (`GET /api/v1/projects/:projectId/knowledge-candidates-review-summary`): pending Candidates (new promotions and
 * revalidation updates) and revalidation results that needed no review (`no_impact`: one per Knowledge item and Note or
 * Inquiry Thread change event checked), with the route's one-line summary of those counts. Counts only — never a
 * Candidate's title or content — read only while the person can read that Project (`getReviewSummary`,
 * `assertProjectReadable`): the Candidates they may see (Space-shared or their own; Candidates come from Notes,
 * discussion threads and experiment interpretations, never a Source connection), and the results whose Knowledge item
 * they may see in the Wiki (`knowledgeItemReadableSql`) and whose change event's own Note or Thread they may read (a Note
 * as its detail reads it, its Source lineage included).
 * Attributed to the Project its path names, as the read verified it (`projectParam`); the path id is checked as the
 * route always did (`requiredString`).
 *
 * The Project gate alone never releases a count of Knowledge items: the model's `no_impact` counts only the results
 * attributed to the source the item's formal promotion pinned (`noImpactResults`) whose item and source the release
 * both admit, each judged once on its own as the summary naming it alone (`modelPage`) through its own gate at summary
 * level (`ownGatedSummary`: its Source lineage judged, never counted as read, its delivery pinned to the reader's grant
 * so a revocation stops a continued context). A result left out leaves the model's count and summary untold
 * (`skipsUntold`): the model's result reads as if it never existed, and only the receipt counts its item as withheld.
 * The counted items and sources are named beside the Project in the ledger and a member's notice, each as far as that
 * member may read it; the notice is rooted in the Project and carries no count, and no change event is named anywhere.
 */
export const knowledgeReviewSummaryPersonRead = personReadEntry({
  id: "knowledge.candidates.review_summary", resource: "project", url: "/api/v1/projects/:projectId/knowledge-candidates-review-summary",
  deps: (db: Queryable) => db,
  pointers: (row, input) => [projectParam(input),
    ...[COUNTED_ITEMS, COUNTED_SOURCES].flatMap(key => pointersOf("space_object", row, key).map(ownGatedSummary))],
  // The Project gate, the Note sources' lineage and the counts in one snapshot (`withReadSnapshot`): a Source revoked
  // after its lineage was judged never lets a result added with it be counted. The Assistant's read joins its own.
  read: (db, identity, { params }) => withReadSnapshot(db, tx =>
    new KnowledgePromotionCandidateService(tx).getReviewSummary(identity, requiredString(params.projectId, "project_id"))),
  skipsUntold: true,
  modelPage: async (db, identity, { params }, releasable) => {
    const service = new KnowledgePromotionCandidateService(db);
    const projectId = requiredString(params.projectId, "project_id");
    const counts = await service.getReviewSummary(identity, projectId);
    const results = await service.noImpactResults(identity, projectId);
    // Each item and each attributed source judged once, however many results share it.
    const items = [...new Set(results.map(result => result.item))];
    const sources = [...new Set(results.flatMap(result => result.source ? [result.source] : []))];
    const verdicts = await releasable([
      ...items.map(id => ({ ...counts, [COUNTED_ITEMS]: [{ id }], [COUNTED_SOURCES]: [] })),
      ...sources.map(id => ({ ...counts, [COUNTED_ITEMS]: [], [COUNTED_SOURCES]: [{ id }] })),
    ]);
    const admitted = new Set([...items, ...sources].filter((_, index) => verdicts[index]));
    const given = results.filter(result => result.source && admitted.has(result.item) && admitted.has(result.source));
    const perItem = new Map<string, number>();
    for (const result of given) perItem.set(result.item, (perItem.get(result.item) ?? 0) + result.results);
    const page: ModelSummary = {
      ...reviewSummary({ ...counts, no_impact: given.reduce((sum, result) => sum + result.results, 0) }),
      [COUNTED_ITEMS]: [...perItem].map(([id, count]) => ({ id, results: count })),
      [COUNTED_SOURCES]: [...new Set(given.map(result => result.source!))].map(id => ({ id })),
    };
    // An item counts as withheld when any of its results is left out; one left out only for want of attribution says so.
    const partial = new Set(results.filter(result => !given.includes(result)).map(result => result.item));
    const unattributed = results.some(result => !result.source);
    return { page, skipped: partial.size, ...(unattributed && { reason: "unverifiable_source" as const }) };
  },
  modelRow: row => {
    const { [COUNTED_ITEMS]: _items, [COUNTED_SOURCES]: _sources, ...summary } = row as ModelSummary;
    return summary;
  },
});
