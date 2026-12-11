import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { syncBuiltinPrompts } from "../../src/modules/prompts/builtins.js";
import { ProjectResearchArtifactService } from "../../src/modules/projectResearch/artifactService.js";
import { ProjectResearchSynthesisCoordinator } from "../../src/modules/projectResearch/pipeline/synthesisCoordinator.js";
import { HttpError, withQueryableTransaction, type Queryable } from "../../src/modules/routeUtils/common.js";
import { seedResearchOperation } from "./researchSeeds.js";

/**
 * The formal requeue's first lock (`lockOperationRow`): the Operation's owning Project `FOR UPDATE`, before the
 * Operation row and the in-place matrix rewrite.
 */
export const REQUEUE_PROJECT_LOCK = /^\s*SELECT status FROM projects\s+WHERE id=\$1 AND space_id=\$2 AND deleted_at IS NULL\s+FOR UPDATE/;

/**
 * A reader's Project-phase audience share (`lockProjectAudience`), taken for every planned Project before its Run. A
 * physical send admission takes the same statement, after the Space egress advisory lock.
 */
export const PROJECT_AUDIENCE_SHARE = /^\s*SELECT owner_user_id FROM projects WHERE id=\$1 AND space_id=\$2 FOR SHARE\s*$/;

/** The matrix writer's in-place rewrite of an existing matrix row (`ensureEvidenceMatrix`). */
export const MATRIX_REWRITE = /^\s*UPDATE artifacts\s+SET content=\$1, title=\$2, updated_at=\$3, metadata_json=\$4::jsonb\s+WHERE id=\$5/;

/**
 * A failed synthesis Operation of the research `project` and its two Evidence Matrix writers, both in their own
 * transaction or in `on`'s open one:
 *
 * - `requeue`, the formal in-place requeue: `ProjectResearchSynthesisCoordinator.queue` from `failed`, as a synthesis
 *   retry (`retryFailedOperation`) calls it. `advanceOperation` takes the Project `FOR UPDATE`, then the Operation
 *   row (`lockOperationRow`), then `ensureEvidenceMatrix` rewrites the Operation's matrix in place and the synthesis
 *   Run is queued, all in one transaction. The provider is the research Runtime Profile's, else the Space default.
 * - `write`, a row-level fixture: `ensureEvidenceMatrix` alone, without the Project or Operation lock any formal
 *   caller holds first. It creates the matrix, and a regression using it to rewrite proves only the row-level
 *   `artifacts` lock or the locked recheck, never the formal writer's order.
 */
export async function requeueableEvidenceMatrix(pool: Pool, input: {
  space: string; owner: string; project: string; catalogRoot: string; runtimeProfileId?: string | null;
}) {
  await syncBuiltinPrompts(pool, input.catalogRoot, ["project_research.synthesis"]);
  const operation = randomUUID(), workflow = randomUUID();
  await seedResearchOperation(pool, {
    id: operation, space: input.space, project: input.project, owner: input.owner, now: new Date().toISOString(), status: "failed",
    title: "Synthetic synthesis requeue",
    progress: {
      schema_version: "project_research_operation.v1", run_kind: "baseline", workflow_id: workflow,
      research_question: "Synthetic lattice question", report_depth: "full", runtime_profile_id: input.runtimeProfileId ?? null,
      current_stage: "failed", failed_stage: "synthesis", stage_state: "failed",
      source_item_ids: [], channel_ids: [], checkpoint_ids: [], artifact_ids: [], synthesis_run_id: null,
    },
  });
  const matrix = { spaceId: input.space, projectId: input.project, workflowId: workflow, operationId: operation, ownerUserId: input.owner };
  const write = (on?: Queryable) => withQueryableTransaction(on ?? pool, tx => new ProjectResearchArtifactService(tx).ensureEvidenceMatrix(matrix));
  const requeue = async (on?: Queryable) => {
    const result = await new ProjectResearchSynthesisCoordinator(on ?? pool, {} as ConstructorParameters<typeof ProjectResearchSynthesisCoordinator>[1])
      .queue({ spaceId: input.space, userId: input.owner, projectId: input.project, operationId: operation, workflowId: workflow, from: ["failed"], reuseExistingRun: false });
    if (!result.applied) throw new HttpError(409, `Synthesis requeue not applied: ${result.reason}`);
    return String(result.state?.matrix_artifact_id);
  };
  return { operation, write, requeue };
}
