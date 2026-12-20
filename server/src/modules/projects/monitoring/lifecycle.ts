import { withQueryableTransaction } from '../../routeUtils/common.js';
import { lockActiveProjectForMutation } from '../access.js';
import type { JobStatus } from '../../jobs/repository.js';
import { tryWithDedicatedSessionAdvisoryLock } from '../../../db/advisoryLock.js';
import { recoverInterruptedMonitoringWork } from '../../sources/monitoring/recovery.js';
import type { Queryable } from '../../routeUtils/common.js';
import { MONITORING_TASK, monitoringDispatchUntil, nextMonitoringSlot } from '../../sources/monitoring/schedule.js';
import { MonitoringControlError } from './operationErrors.js';
import { getVersion, versionOut } from './repository.js';
import { assertMonitoringOwnsSource } from './sourceOwnership.js';

/**
 * Pauses or resumes one monitoring (`monitoringId`, its active version `expectedVersionId`), or pauses every monitoring
 * of an archived Project. Callers hold the Project row lock before touching the schedule.
 */
export async function setMonitoringPausedLocked(
  db: Queryable, spaceId: string, projectId: string,
  change: { monitoringId: string; paused: boolean; expectedVersionId: string; resumedBy?: string } | { paused: true; archivedAt: string },
): Promise<void> {
  if ('archivedAt' in change) {
    await db.query(`UPDATE project_information_monitorings SET paused=1,updated_at=$3::timestamptz WHERE project_id=$1 AND space_id=$2`, [projectId, spaceId, change.archivedAt]);
    await db.query(`UPDATE scheduler_tasks t SET status='paused',metadata_json=(t.metadata_json-'retry_after')||'{"blocked_reason":null}'::jsonb,updated_at=$3::timestamptz
       FROM project_information_monitorings m WHERE t.task_type=$4 AND t.task_key=m.id AND t.space_id=m.space_id AND m.project_id=$1 AND m.space_id=$2`,
      [projectId, spaceId, change.archivedAt, MONITORING_TASK]);
    return;
  }
  const result = await db.query(`
    UPDATE project_information_monitorings SET paused=$5,updated_at=now()
     WHERE id=$1 AND space_id=$2 AND project_id=$3 AND active_version_id=$4
     RETURNING id`, [change.monitoringId, spaceId, projectId, change.expectedVersionId, change.paused ? 1 : 0]);
  if (!result.rows.length) throw new MonitoringControlError(409, 'Monitoring version changed');

  const config = versionOut(await getVersion(db, spaceId, projectId, change.expectedVersionId)).config;
  const schedule = config.schedule ?? null;
  // Resuming installs the schedule again: refused (and the update above rolled back) while a topic owns the Source.
  if (!change.paused) await assertMonitoringOwnsSource(db, spaceId, config.source_channel_id);
  // A resume keeps a slot that is still collecting time (before its dispatch window closes). A slot whose window
  // closed while paused, or a rule that ended meanwhile, is not collected late: the rule's next slot from now, or
  // nothing due once it has ended.
  let next: { replace: boolean; at: string | null } = { replace: false, at: null };
  if (!change.paused && schedule) {
    const stored = (await db.query<{ next_run_at: Date | string | null }>(
      `SELECT next_run_at FROM scheduler_tasks WHERE task_type=$1 AND task_key=$2 AND space_id=$3`, [MONITORING_TASK, change.monitoringId, spaceId])).rows[0]?.next_run_at;
    const now = new Date();
    const slot = stored ? new Date(stored) : null;
    const closes = slot ? monitoringDispatchUntil(config, slot) : null;
    if (!slot || (slot <= now && (!closes || closes <= now))) next = { replace: true, at: nextMonitoringSlot(config, now)?.toISOString() ?? null };
  }
  await db.query(`
    UPDATE scheduler_tasks
       SET status=$4,metadata_json=(metadata_json-'retry_after')||'{"blocked_reason":null}'::jsonb,updated_at=now(),
           next_run_at=CASE WHEN $5::boolean THEN $6::timestamptz ELSE next_run_at END,
           user_id=COALESCE($7::varchar,user_id)
     WHERE task_type=$1 AND task_key=$2 AND space_id=$3`,
    [MONITORING_TASK, change.monitoringId, spaceId, change.paused || !schedule ? 'paused' : 'active', next.replace, next.at,
      !change.paused ? change.resumedBy ?? null : null]);
}

const terminalJobs: ReadonlySet<JobStatus> = new Set<JobStatus>(['completed', 'failed', 'cancelled']);
/**
 * Closes the stopped collections of one monitoring (or of every monitoring of the Project when `monitoringId` is
 * null). Project lock is held by the caller. Never wait for or retire a live coordinator: each monitoring's
 * coordinator holds its own session lock, so one monitoring's live run never blocks another's repair.
 */
export async function reconcileStoppedMonitoring(db: Queryable, spaceId: string, projectId: string, monitoringId: string | null = null): Promise<void> {
  const ids = monitoringId ? [monitoringId] : (await db.query<{ id: string }>(`SELECT id FROM project_information_monitorings WHERE space_id=$1 AND project_id=$2 ORDER BY id`, [spaceId, projectId])).rows.map(row => row.id);
  for (const id of ids) await tryWithDedicatedSessionAdvisoryLock(db, monitoringRunLock(spaceId, id), async tx => {
    const operations = await tx.query<{
      id: string;
    }>(`SELECT id FROM project_operations WHERE space_id=$1 AND project_id=$2 AND status='active' AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'monitoring_id'=$3 FOR UPDATE`, [spaceId, projectId, id]);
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
/** The session lock one monitoring's coordinator holds while it collects (one collection at a time per monitoring). */
export const monitoringRunLock = (spaceId: string, monitoringId: string) => `monitoring-run:${spaceId}:${monitoringId}`;
export async function stoppedMonitoringJob(db: Queryable, spaceId: string, operationId: string): Promise<boolean> {
  const jobs = await db.query<{
    status: JobStatus;
  }>(`SELECT status FROM jobs WHERE space_id=$1 AND job_type='project_information_monitoring' AND payload_json->>'operation_id'=$2`, [spaceId, operationId]);
  return !jobs.rows.some(j => !terminalJobs.has(j.status));
}

/** Internal Sources recovery port: close dead work even when its former owner lost dispatch authority. */
export async function reconcileMonitoringCoordinator(db: Queryable, spaceId: string, projectId: string, monitoringId: string) {
  await withQueryableTransaction(db, async tx => {
    await lockActiveProjectForMutation(tx, spaceId, projectId);
    await reconcileStoppedMonitoring(tx, spaceId, projectId, monitoringId);
  });
}
