import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { JobHandlerRegistry, JobHandlerResult } from "../jobs/handlerRegistry.js";
import { RUN_LIVE_INPUT_WAKE_JOB } from "../runs/liveInputService.js";
import { readRunRecord } from "../runs/runRecordRead.js";
import { AgentGroupRunLifecycleProjector } from "./lifecycleProjector.js";

/**
 * A person's message was saved for a Run waiting on its delegated Agents: wake
 * that Run now. When the Run is still leaving its previous turn, its own park
 * reconciliation (`RunOrchestrationService`) finds the same message instead.
 */
export function registerRunLiveInputWakeHandler(registry: JobHandlerRegistry, config: ServerConfig): void {
  if (!config.databaseUrl) return;
  const pool = getDbPool(config.databaseUrl);
  registry.register(RUN_LIVE_INPUT_WAKE_JOB, async (job): Promise<JobHandlerResult> => {
    const runId = typeof job.payload.run_id === "string" ? job.payload.run_id : "";
    if (!runId) throw new Error(`${RUN_LIVE_INPUT_WAKE_JOB} requires a run`);
    const run = await readRunRecord(pool, job.space_id, runId);
    if (run) await new AgentGroupRunLifecycleProjector(pool, config).reconcileWaitingRun(run);
    return { run_id: runId };
  });
}
