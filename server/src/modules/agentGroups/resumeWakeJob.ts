import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { optionalString } from "../routeUtils/common.js";
import type { JobHandlerRegistry, JobHandlerResult } from "../jobs/handlerRegistry.js";
import { AgentGroupRunService } from "./service.js";
import { AGENT_GROUP_RESUME_WAKE_JOB } from "./resumeWakeRequest.js";

/**
 * Wakes nothing unless the group is still active and the person who resumed it
 * still manages it: a later pause or cancel, or a withdrawn permission, ends the
 * obligation. Each parked Run is re-checked in its own transaction, so a repeat
 * after a crash queues nothing twice.
 */
export function registerAgentGroupResumeWakeHandler(registry: JobHandlerRegistry, config: ServerConfig): void {
  if (!config.databaseUrl) return;
  const pool = getDbPool(config.databaseUrl);
  registry.register(AGENT_GROUP_RESUME_WAKE_JOB, async (job): Promise<JobHandlerResult> => {
    const groupId = optionalString(job.payload.group_id);
    if (!groupId || !job.user_id) throw new Error(`${AGENT_GROUP_RESUME_WAKE_JOB} requires group_id and user_id`);
    const service = new AgentGroupRunService(config, pool);
    const status = (await pool.query<{ status: string }>(
      "SELECT status FROM agent_run_groups WHERE space_id = $1 AND id = $2", [job.space_id, groupId])).rows[0]?.status;
    if (status !== "active") return { group_id: groupId, woken: false, reason: "not_active" };
    // Only a withdrawn permission ends the obligation; a failed read is the Job's to retry.
    if (!await service.managesGroup(pool, { spaceId: job.space_id, userId: job.user_id }, groupId)) {
      return { group_id: groupId, woken: false, reason: "not_managed" };
    }
    await service.reevaluateParkedRuns(job.space_id, groupId);
    return { group_id: groupId, woken: true };
  });
}
