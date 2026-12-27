import { randomUUID } from "node:crypto";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { lockActiveProjectForMutation } from "../projects/access.js";
import type { Queryable } from "../routeUtils/common.js";

const STANDING_COMPARISON_WINDOW_MINUTES = 15;
export const STANDING_COMPARISON_JOB_TYPE = "project_research_standing_dispatch";
export type StandingBatchRow = {
  id: string;
  space_id: string;
  project_id: string;
  status: string;
  source_item_ids_json: unknown;
  ready_at: unknown;
  run_id: string | null;
  missing_baseline_role: string | null;
  error: string | null;
  created_at: unknown;
  updated_at: unknown;
  completed_at: unknown;
};

/** Pending past its window: the only dispatch it had is no longer coming. */
export function isStandingBatchOverdue(batch: { ready_at: unknown }, now: Date): boolean {
  const readyAt = batch.ready_at instanceof Date ? batch.ready_at : new Date(String(batch.ready_at));
  return !Number.isNaN(readyAt.getTime()) && readyAt.getTime() + STANDING_COMPARISON_WINDOW_MINUTES * 60_000 < now.getTime();
}

export function standingBatchItemIds(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((item): item is string => typeof item === "string" && item.length > 0))]
    : [];
}

/** Called inside the Project routing transaction after a matching item lands. */
export async function collectStandingComparisonItem(db: Queryable, input: { spaceId: string; projectId: string; sourceItemId: string }, now = new Date()): Promise<string> {
  // Routing already owns this lock. Taking it here as well makes direct
  // callers safe and establishes the one lock order used by collection and
  // dispatch: Project first, then its pending batch.
  await lockActiveProjectForMutation(db, input.spaceId, input.projectId);
  const existing = await db.query<StandingBatchRow>(
    `SELECT * FROM project_research_standing_batches
      WHERE space_id=$1 AND project_id=$2 AND status='pending'
      FOR UPDATE`,
    [input.spaceId, input.projectId],
  );
  const row = existing.rows[0];
  if (row) {
    const ids = standingBatchItemIds(row.source_item_ids_json);
    if (!ids.includes(input.sourceItemId)) ids.push(input.sourceItemId);
    await db.query(
      `UPDATE project_research_standing_batches
          SET source_item_ids_json=$4::jsonb,updated_at=$5
        WHERE id=$1 AND space_id=$2 AND project_id=$3`,
      [row.id, input.spaceId, input.projectId, JSON.stringify(ids), now.toISOString()],
    );
    // A batch still pending after its window is one whose dispatch job gave
    // up. New material re-arms it; dispatch is idempotent under its lock.
    if (isStandingBatchOverdue(row, now)) await enqueueStandingComparisonDispatch(db, input.spaceId, input.projectId, row.id, null, now);
    return row.id;
  }

  const batchId = randomUUID();
  const readyAt = new Date(now.getTime() + STANDING_COMPARISON_WINDOW_MINUTES * 60_000);
  await db.query(
    `INSERT INTO project_research_standing_batches (
       id,space_id,project_id,status,source_item_ids_json,window_started_at,ready_at,created_at,updated_at
     ) VALUES ($1,$2,$3,'pending',$4::jsonb,$5,$6,$5,$5)`,
    [batchId, input.spaceId, input.projectId, JSON.stringify([input.sourceItemId]), now.toISOString(), readyAt.toISOString()],
  );
  await enqueueStandingComparisonDispatch(db, input.spaceId, input.projectId, batchId, null, now, readyAt);
  return batchId;
}

export async function enqueueStandingComparisonDispatch(
  db: Queryable,
  spaceId: string,
  projectId: string,
  batchId: string,
  userId: string | null,
  now: Date,
  scheduledAt: Date = now,
): Promise<void> {
  await new PgJobQueueRepository(db).enqueue({
    job_type: STANDING_COMPARISON_JOB_TYPE,
    space_id: spaceId,
    user_id: userId,
    scheduled_at: scheduledAt,
    payload: { batch_id: batchId, project_id: projectId },
  }, now);
}
