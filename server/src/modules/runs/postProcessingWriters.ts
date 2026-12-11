import type { Queryable } from "../routeUtils/common.js";

/**
 * Whether the Run at `alias` is a Source post-processing Run (`sources/postProcessing/service.ts`): a post-processing
 * record names it, or its contract declares that managed execution or carries that writer's frozen inputs — the same
 * test `ClosureReader.postProcessingInputs` uses to tell such a Run from any other. Its text, and every Artifact it
 * wrote, is rendered from those frozen inputs, so the model channel gives either only with the Run's whole closure.
 */
export const postProcessingRunSql = (alias: string) => `(EXISTS (SELECT 1 FROM source_post_processing_runs pp
      WHERE pp.space_id=${alias}.space_id AND pp.agent_run_id=${alias}.id)
    OR ${alias}.contract_snapshot_json->'policy_context_json'->>'managed_execution'='source_post_processing'
    OR ${alias}.contract_snapshot_json ? 'source_post_processing_inputs_json')`;

const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();

/** The Source post-processing Runs among `ids` ({@link postProcessingRunSql}). */
export async function postProcessingRuns(db: Queryable, spaceId: string, ids: readonly string[]): Promise<Set<string>> {
  const wanted = sortedUnique(ids);
  if (!wanted.length) return new Set();
  const { rows } = await db.query<{ id: string }>(
    `SELECT r.id FROM runs r WHERE r.space_id=$1 AND r.id=ANY($2::varchar[]) AND ${postProcessingRunSql("r")}`, [spaceId, wanted]);
  return new Set(rows.map(row => row.id));
}

/**
 * The Source post-processing Run that wrote each Artifact (`artifacts.run_id`: its digest or per-item summary), for the
 * Artifacts among `ids` that one wrote. The Artifact's text is that Run's output, so it is given to the model only with
 * the Run read in full and its closure (`runOutputModelInputs`), on every path that carries it.
 */
export async function postProcessingArtifactWriters(db: Queryable, spaceId: string, ids: readonly string[]): Promise<Map<string, string>> {
  const wanted = sortedUnique(ids);
  if (!wanted.length) return new Map();
  const { rows } = await db.query<{ id: string; run_id: string }>(
    `SELECT a.id, a.run_id FROM artifacts a JOIN runs r ON r.space_id=a.space_id AND r.id=a.run_id
      WHERE a.space_id=$1 AND a.id=ANY($2::varchar[]) AND ${postProcessingRunSql("r")}`, [spaceId, wanted]);
  return new Map(rows.map(row => [row.id, row.run_id]));
}
