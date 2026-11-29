import { withQueryableTransaction } from '../../routeUtils/common.js';
import { lockActiveProjectForMutation } from '../access.js';
import type { JobStatus } from '../../jobs/repository.js';
import { tryWithDedicatedSessionAdvisoryLock } from '../../../db/advisoryLock.js';
import { recoverInterruptedMonitoringWork } from '../../sources/monitoring/recovery.js';
import type { Queryable } from '../../routeUtils/common.js';
import { MONITORING_TASK } from '../../sources/monitoring/schedule.js';
import { MonitoringControlError } from './operationErrors.js';
import { getVersion, versionOut } from './repository.js';

/** Both callers hold the Project row lock before touching the schedule. */
export async function setMonitoringPausedLocked(
  db: Queryable, spaceId: string, projectId: string,
  change: { paused: boolean; expectedVersionId: string } | { paused: true; archivedAt: string },
): Promise<void> {
  const expected = 'expectedVersionId' in change ? change.expectedVersionId : null;
  const archivedAt = 'archivedAt' in change ? change.archivedAt : null;
  const result = await db.query(`
    UPDATE projects SET information_monitoring_paused=$4,updated_at=COALESCE($5::timestamptz,now())
     WHERE id=$1 AND space_id=$2 AND ($3::varchar IS NULL OR active_information_monitoring_version_id=$3)
     RETURNING id`, [projectId, spaceId, expected, change.paused ? 1 : 0, archivedAt]);
  if (!result.rows.length) throw new MonitoringControlError(409, 'Monitoring version changed');

  const schedule = expected === null ? null : versionOut(await getVersion(db, spaceId, projectId, expected)).config.schedule;
  await db.query(`
    UPDATE scheduler_tasks
       SET status=$4,metadata_json=(metadata_json-'retry_after')||'{"blocked_reason":null}'::jsonb,updated_at=COALESCE($5::timestamptz,now())
     WHERE task_type=$1 AND task_key=$2 AND space_id=$3`,
    [MONITORING_TASK, projectId, spaceId, change.paused || !schedule ? 'paused' : 'active', archivedAt]);
}

const terminalJobs: ReadonlySet<JobStatus> = new Set<JobStatus>(['completed', 'failed', 'cancelled']);
/** Project lock is held by the caller. Never wait for or retire a live coordinator. */
export async function reconcileStoppedMonitoring(db: Queryable, spaceId: string, projectId: string): Promise<void> {
  await tryWithDedicatedSessionAdvisoryLock(db, `monitoring-run:${spaceId}:${projectId}`, async tx => {
    const operations = await tx.query<{
      id: string;
    }>(`SELECT id FROM project_operations WHERE space_id=$1 AND project_id=$2 AND status='active' AND progress_json->>'purpose'='information_monitoring' FOR UPDATE`, [spaceId, projectId]);
    for (const op of operations.rows) {
      const jobs = await tx.query<{
        status: JobStatus;
      }>(`SELECT status FROM jobs WHERE space_id=$1 AND job_type='project_information_monitoring' AND payload_json->>'operation_id'=$2 FOR UPDATE`, [spaceId, op.id]);
      if (jobs.rows.some(j => !terminalJobs.has(j.status))) continue;
      const children = await tx.query(`SELECT id FROM runs WHERE space_id=$1 AND contract_snapshot_json->'source'->>'id'=$2 AND status NOT IN ('succeeded','degraded','failed','cancelled','orphaned') LIMIT 1`, [spaceId, op.id]);
      if (children.rows.length) continue;
      await recoverInterruptedMonitoringWork(tx, spaceId, op.id);
      await tx.query(`UPDATE project_operations SET status='completed',progress_json=progress_json||jsonb_build_object('phase','partial','reason','processing_failed','recovery_required',true,'as_of',now()),updated_at=now() WHERE id=$1 AND space_id=$2 AND status='active'`, [op.id, spaceId]);
    }
  });
}
export async function stoppedMonitoringJob(db: Queryable, spaceId: string, operationId: string): Promise<boolean> {
  const jobs = await db.query<{
    status: JobStatus;
  }>(`SELECT status FROM jobs WHERE space_id=$1 AND job_type='project_information_monitoring' AND payload_json->>'operation_id'=$2`, [spaceId, operationId]);
  return !jobs.rows.some(j => !terminalJobs.has(j.status));
}

/** Internal Sources recovery port: close dead work even when its former owner lost dispatch authority. */
export async function reconcileMonitoringCoordinator(db: Queryable, spaceId: string, projectId: string) {
  await withQueryableTransaction(db, async tx => {
    await lockActiveProjectForMutation(tx, spaceId, projectId);
    await reconcileStoppedMonitoring(tx, spaceId, projectId);
  });
}
