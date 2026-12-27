import type { Queryable } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { STOPPED_MERGE_STATUSES, TASK_MERGE_JOB } from "./taskMergeStatuses.js";

/**
 * A Location's git state changed (a heartbeat reported a new HEAD or dirty
 * state): merges waiting on it run now, and a blocked merge (conflict, failed
 * checks, failure) is tried again when the checkout now has its main branch
 * checked out at a commit other than the one it was blocked against — the
 * person may have fixed it there. A commit on another branch changes nothing
 * the merge depends on, so it does not run the Task's checks again. A merge
 * that stopped before it knew its main branch retries on any HEAD move.
 */
export async function wakeTaskMergesForLocations(
  db: Queryable,
  locationIds: string[],
  /** Of those, the Locations whose HEAD moved: only that can change a conflict or a check. */
  headMoved: string[] = locationIds,
): Promise<void> {
  if (locationIds.length === 0) return;
  await db.query(
    `UPDATE jobs SET scheduled_at = now(), updated_at = now()
      WHERE job_type = '${TASK_MERGE_JOB}' AND status = 'pending'
        AND payload_json->>'workspace_location_id' = ANY($1::varchar[])
        AND scheduled_at > now()`,
    [locationIds],
  );
  const blocked = await db.query<{ id: string; space_id: string; task_id: string; workspace_location_id: string; requested_by_user_id: string; execution_host_id: string }>(
    `SELECT m.id, m.space_id, m.task_id, m.workspace_location_id, m.requested_by_user_id, wl.execution_host_id
       FROM task_merges m
       JOIN workspace_locations wl ON wl.id = m.workspace_location_id
       JOIN tasks t ON t.id = m.task_id AND t.space_id = m.space_id
      WHERE m.workspace_location_id = ANY($1::varchar[])
        AND m.status = ANY($2::text[])
        AND t.status = 'done' AND t.deleted_at IS NULL
        AND (m.main_branch IS NULL
             OR (wl.branch = m.main_branch AND wl.git_head IS DISTINCT FROM m.onto_commit))
        AND NOT EXISTS (
          SELECT 1 FROM jobs j
           WHERE j.job_type = '${TASK_MERGE_JOB}' AND j.status IN ('pending', 'claimed', 'running')
             AND j.payload_json->>'merge_id' = m.id
        )`,
    [headMoved, STOPPED_MERGE_STATUSES],
  );
  const queue = new PgJobQueueRepository(db);
  for (const merge of blocked.rows) {
    await queue.enqueue({
      job_type: TASK_MERGE_JOB,
      space_id: merge.space_id,
      user_id: merge.requested_by_user_id,
      payload: {
        merge_id: merge.id,
        task_id: merge.task_id,
        workspace_location_id: merge.workspace_location_id,
        host_id: merge.execution_host_id,
      },
    });
  }
}
