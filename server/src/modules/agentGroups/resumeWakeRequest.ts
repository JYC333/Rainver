import { type Queryable } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";

export const AGENT_GROUP_RESUME_WAKE_JOB = "agent_group_resume_wake";

/**
 * Resuming a group owes its parked Runs a re-evaluation: a dependency may have
 * finished while it was paused and woke nobody. The obligation commits with the
 * status change; one pending wake per group is enough, since it reads the group
 * as it is when it runs.
 */
export async function enqueueAgentGroupResumeWake(db: Queryable, input: { spaceId: string; userId: string; groupId: string }): Promise<void> {
  const existing = await db.query(
    `SELECT 1 FROM jobs WHERE space_id = $1 AND job_type = $2 AND payload_json->>'group_id' = $3 AND status = 'pending' LIMIT 1`,
    [input.spaceId, AGENT_GROUP_RESUME_WAKE_JOB, input.groupId],
  );
  if (existing.rows[0]) return;
  await new PgJobQueueRepository(db).enqueue({
    job_type: AGENT_GROUP_RESUME_WAKE_JOB, space_id: input.spaceId, user_id: input.userId, max_attempts: 5,
    payload: { group_id: input.groupId },
  });
}
