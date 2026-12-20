import type { Queryable } from "../../routeUtils/common.js";

const STUCK_RUN_AFTER_SECONDS = 600;

/**
 * A run stuck at `status='running'` (server crash/restart mid-run, since the
 * sandboxed child process runs outside any DB transaction) would otherwise
 * permanently block its connection from being re-enqueued — the "no
 * in-flight scan check of the shared scan admission
 * (`PgSourcesRepository.scanChannel`) treats `running` as in-flight forever. Mirrors the generic job queue's
 * `reclaimStuckJobs` (`server/src/modules/jobs/worker.ts`) at the
 * `source_handler_runs` level.
 */
export async function reclaimStuckCustomSourceHandlerRuns(
  db: Queryable,
  stuckAfterSeconds = STUCK_RUN_AFTER_SECONDS,
): Promise<number> {
  const now = new Date().toISOString();
  const result = await db.query<{ reclaimed: number }>(
    `WITH stuck AS (
       UPDATE source_handler_runs
          SET status = 'failed', failure_class = 'stuck_reclaimed', completed_at = $1
        WHERE status = 'running'
          AND started_at IS NOT NULL
          AND started_at <= $1::timestamptz - make_interval(secs => $2)
        RETURNING space_id, extraction_job_id
     ), paired AS (
       SELECT space_id, extraction_job_id FROM stuck
       UNION
       SELECT space_id, extraction_job_id FROM source_handler_runs
        WHERE status = 'failed' AND failure_class = 'stuck_reclaimed'
     ), settled AS (
       UPDATE extraction_jobs jobs
          SET status = 'failed', completed_at = $1, error_code = 'stuck_reclaimed',
              error_message = 'Custom Source scan failed (stuck_reclaimed).'
         FROM paired
        WHERE jobs.id = paired.extraction_job_id AND jobs.space_id = paired.space_id
          AND jobs.status IN ('pending', 'running')
        RETURNING jobs.id
     )
     SELECT count(*)::int AS reclaimed FROM stuck`,
    [now, stuckAfterSeconds],
  );
  return result.rows[0]?.reclaimed ?? 0;
}
