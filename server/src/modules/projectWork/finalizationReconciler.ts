import type { ServerConfig } from "../../config.js";
import { runFinalizationReconcilerRegistry } from "../runs/finalizationReconcilerRegistry.js";
import { closeReportedTasks } from "./runCloseOut.js";
import { settleTasksForRun } from "./settlement.js";

/**
 * Run settlement is triggered from finalization, and only from there.
 * Finalization is where the evaluation is bridged into `task_evaluations`
 * and where the Supervisor decides retry-or-hold, and the registry runs after
 * both — so this is the first moment the settlement decision has the facts
 * it is defined on. A cancelled Run is finalized too (nothing to evaluate,
 * so at once), by the route that cancelled it or by the jobs worker's sweep
 * of terminal Task Runs nobody finalized (`reconcileUnfinalizedTaskRuns`).
 *
 * The close of a Task a conversation turn reported finished is the same step: both answer what the finished Run means
 * for its Tasks, both are idempotent, and one key keeps Runs settled before the close existed from being settled again.
 */
export function registerProjectWorkRunFinalizationReconciler(config: Pick<ServerConfig, "databaseUrl">): void {
  runFinalizationReconcilerRegistry.register("project_work", {
    reconcile: async (db, run) => {
      await settleTasksForRun(db, run.space_id, run.id);
      await closeReportedTasks(db, run, config);
    },
  }, "projectWork");
}
