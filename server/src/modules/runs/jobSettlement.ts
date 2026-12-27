import type { RunJobSettlement } from "../jobs/repository.js";
import { PgRunRepository } from "./repository.js";

/** A completed Run or a parked Run has no work left on this Job. */
const RUN_NOT_ENDED_BY_JOB = new Set([
  "succeeded",
  "failed",
  "degraded",
  "cancelled",
  "orphaned",
  "waiting_for_review",
  "waiting_for_dependency",
]);

/**
 * Ends the Run a job was going to perform, through the Run repository's one
 * terminal write — proposals, attempt, locks — never by writing `runs`
 * here. A Run already ended, or parked for a person's decision, is left
 * alone, as is a failure of a Run whose committed stop still has its active
 * canceller (`cancellationOwnsRun`): that canceller settles it `cancelled`.
 * Callers hold the Run row (`lockBackingRun`). Finalization, and with it the
 * Task's settlement, follows from the jobs worker's sweep of unfinalized Task Runs.
 */
export const settleRunBehindJob: RunJobSettlement = async function(
  db, spaceId, runId, ending, agentJobId,
) {
  const runs = new PgRunRepository(db);
  const run = await runs.getRun(spaceId, runId);
  if (!run || RUN_NOT_ENDED_BY_JOB.has(run.status)) return;
  if (ending.status === "failed" && await runs.cancellationOwnsRun(spaceId, runId)) return;
  await runs.markRunTerminal({
    run_id: runId,
    space_id: spaceId,
    status: ending.status,
    output_json: {},
    error_json: { error_code: ending.error_code, error_text: ending.error_text },
    completed_at: ending.completed_at,
    expected_agent_job_id: agentJobId,
  });
};
