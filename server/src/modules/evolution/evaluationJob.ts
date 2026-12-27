import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { EVOLVABLE_ASSET_EVALUATION_JOB, EvaluationHarnessService } from "./evaluationHarnessService.js";
import { nonBlankString } from "../routeUtils/values.js";

export function registerEvaluationHarnessHandler(registry: JobHandlerRegistry, config: ServerConfig): void {
  registry.register(EVOLVABLE_ASSET_EVALUATION_JOB, async (job) => {
    const evaluationRunId = nonBlankString(job.payload.evaluation_run_id);
    const evaluationCaseId = nonBlankString(job.payload.evaluation_case_id);
    const assetId = nonBlankString(job.payload.asset_id);
    const candidateVersionId = nonBlankString(job.payload.candidate_version_id);
    const candidateRunId = nonBlankString(job.payload.candidate_run_id);
    if (!evaluationRunId || !evaluationCaseId || !assetId || !candidateVersionId || !candidateRunId) {
      throw new Error("evolvable_asset_evaluation job payload is incomplete");
    }
    if (!config.databaseUrl) throw new Error("evolvable asset evaluation requires SERVER_DATABASE_URL");
    return new EvaluationHarnessService(getDbPool(config.databaseUrl)).executeEvaluation({
      evaluationRunId,
      evaluationCaseId,
      assetId,
      candidateVersionId,
      candidateRunId,
    }, job);
  });
}
