import type { ServerConfig } from "../config.js";
import { getDbPool } from "../db/pool.js";
import { sharedHostConnectionRegistry } from "../modules/hosts/connectionRegistry.js";
import { advanceTaskMerge, stopTaskMergeAfterExhaustedAttempts, TASK_MERGE_JOB, type TaskMergeDeps } from "../modules/hosts/taskMerges.js";
import { deferIfSourceReleasePending } from "../modules/hosts/workspaceSourceFence.js";
import { advanceWorkspaceIntegration, failWorkspaceIntegration, type WorkspaceIntegrationDeps } from "../modules/hosts/workspaceIntegrations.js";
import { JobDeferredError, type JobHandlerRegistry } from "../modules/jobs/handlerRegistry.js";
import { PgRunRepository } from "../modules/runs/repository.js";
import { PgVerificationEngine } from "../modules/runs/verification/engine.js";

export function registerTaskMergeHandler(
  registry: JobHandlerRegistry,
  config: ServerConfig,
  deps: Partial<TaskMergeDeps> & Pick<WorkspaceIntegrationDeps, "repair"> = {},
): void {
  if (!config.databaseUrl) return;
  const engine = deps.verify ? null : PgVerificationEngine.fromConfig(config);
  const resolved: TaskMergeDeps = {
    hosts: deps.hosts ?? sharedHostConnectionRegistry,
    markRunTerminal: deps.markRunTerminal ?? ((db, input) => new PgRunRepository(db).markRunTerminal(input)),
    pool: deps.pool ?? getDbPool(config.databaseUrl),
    verify: deps.verify ?? ((input) => engine!.verifyTaskWorkspace(input)),
    ...(deps.resolver ? { resolver: deps.resolver } : {}),
  };
  registry.register(TASK_MERGE_JOB, async (job) => {
    const mergeId = typeof job.payload.merge_id === "string" ? job.payload.merge_id : null;
    if (!mergeId) throw new Error(`${TASK_MERGE_JOB} requires merge_id`);
    const db = getDbPool(config.databaseUrl!);
    let generic=false;
    try {
      generic=Boolean((await db.query('SELECT 1 FROM task_merges WHERE id=$1 AND space_id=$2 AND workspace_id IS NOT NULL',[mergeId,job.space_id])).rowCount);
      if(generic)return await advanceWorkspaceIntegration(db,config,mergeId,job.space_id,{hosts:resolved.hosts,verify:deps.verify,repair:deps.repair});
      return await advanceTaskMerge(db, config, resolved, mergeId, job.space_id);
    } catch (error) {
      if (error instanceof JobDeferredError) throw error;
      deferIfSourceReleasePending(error);
      // The last attempt of a merge that keeps throwing stops it as `failed`
      // the way any other stop is made — the host gives the rebase back, the
      // person is told — so nobody finds a row stuck mid-way. The error
      // itself is the worker's to record, whatever stopping it runs into.
      if (job.attempts >= job.max_attempts && generic) {
        await failWorkspaceIntegration(db,mergeId,job.space_id,error instanceof Error?error.message:String(error));
      } else if (job.attempts >= job.max_attempts) {
        await stopTaskMergeAfterExhaustedAttempts(db, config, resolved, mergeId, job.space_id, error instanceof Error ? error.message : String(error))
          .catch(() => undefined);
      }
      throw error;
    }
  });
}
