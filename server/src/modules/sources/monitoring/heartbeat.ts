import { throwIfAnyFailed } from '../../scheduler/registry.js';
import { recoverMonitoringCoordinators } from './coordinatorRecovery.js';
import { localMonitoringDate } from '../../projects/monitoringControl.js';
import type { Queryable } from '../../routeUtils/common.js';
import { HttpError, withQueryableTransaction } from '../../routeUtils/common.js';
import type { ServerConfig } from '../../../config.js';
import { PgSchedulerTaskStore } from '../../scheduler/taskStore.js';
import { ProjectMonitoringService } from '../../projects/monitoring/service.js';
import { ProjectMonitoringConfigSchema } from '@rainver/protocol';
import { MONITORING_TASK, monitoringSlotKey, nextMonitoringSlot } from './schedule.js';

/** Existing Sources heartbeat dispatches durable Jobs. No IO or new timing loop here. */
export async function enqueueDueMonitoring(db: Queryable, config: ServerConfig, now = new Date()) {
  const failures: unknown[] = [];
  try {
    await recoverMonitoringCoordinators(db, config);
  } catch (error) {
    failures.push(error);
  }
  const store = new PgSchedulerTaskStore(db);
  const due = await store.listDue(MONITORING_TASK, now.toISOString(), 25, {respectRetryAfter:true}).catch(async (error: unknown) => {
    failures.push(error);
    return [];
  });
  // Each due row is one monitoring (task key = monitoring id, ADR 0039 §3): several monitorings of one Project are due,
  // started and blocked independently; their collections share the Project's daily budget.
  for (const candidate of due) await withQueryableTransaction(db, async tx => {
    const owner = (await tx.query<{ project_id: string }>(`SELECT project_id FROM project_information_monitorings WHERE id=$1 AND space_id=$2`, [candidate.task_key, candidate.space_id])).rows[0];
    if (!owner) throw new HttpError(409, 'Monitoring unavailable');
    const projectId = owner.project_id;
    // Match Project -> monitoring -> scheduler order used by activation; re-read after locking.
    await tx.query(`SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR UPDATE`, [projectId, candidate.space_id]);
    await tx.query(`SELECT id FROM project_information_monitorings WHERE id=$1 AND space_id=$2 FOR UPDATE`, [candidate.task_key, candidate.space_id]);
    const task = await tx.query<{
      user_id: string;
      next_run_at: string;
      metadata_json: Record<string, unknown>;
    }>(`SELECT user_id,next_run_at,metadata_json FROM scheduler_tasks WHERE id=$1 AND status='active' AND next_run_at<=$2 FOR UPDATE`, [candidate.id, now.toISOString()]);
    const row = task.rows[0];
    if (!row || !candidate.space_id) return;
    const version = await tx.query<{
      id: string;
      config_hash: string;
      config_json: unknown;
    }>(`SELECT v.id,v.config_hash,v.config_json FROM project_information_monitorings m JOIN projects p ON p.id=m.project_id AND p.space_id=m.space_id JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id WHERE m.id=$1 AND m.space_id=$2 AND p.status='active'`, [candidate.task_key, candidate.space_id]);
    if (!version.rows[0]) throw new HttpError(409, 'Monitoring version unavailable');
    const v = version.rows[0],
      cfg = ProjectMonitoringConfigSchema.parse(v.config_json);
    if (!cfg.schedule) throw new HttpError(409, 'Monitoring schedule unavailable');
    const slot = new Date(row.next_run_at);
    // A collection still working (its slot's window, or a check someone started) finishes first: this slot waits
    // quietly for it, keeping its identity, instead of being reported as blocked. A stopped one is reconciled by start.
    const live = await tx.query(`SELECT 1 FROM project_operations o WHERE o.space_id=$1 AND o.project_id=$2 AND o.status='active' AND o.progress_json->>'purpose'='information_monitoring' AND o.progress_json->>'monitoring_id'=$3 AND EXISTS(SELECT 1 FROM jobs j WHERE j.space_id=o.space_id AND j.job_type='project_information_monitoring' AND j.payload_json->>'operation_id'=o.id AND j.status IN ('pending','claimed','running')) LIMIT 1`, [candidate.space_id, projectId, candidate.task_key]);
    if (live.rows.length) {
      await tx.query(`UPDATE scheduler_tasks SET metadata_json=metadata_json||jsonb_build_object('retry_after',$2::text),updated_at=now() WHERE id=$1`, [candidate.id, new Date(now.getTime() + 60000).toISOString()]);
      return;
    }
    try {
      await new ProjectMonitoringService(tx, config).start({
        spaceId: candidate.space_id,
        userId: row.user_id
      }, projectId, {
        version_id: v.id,
        config_hash: v.config_hash,
        kind: 'check',
        idempotency_key: monitoringSlotKey(cfg, slot, localMonitoringDate(cfg.timezone, slot))
      }, slot.toISOString());
      // Missed slots collapse into this one collection (it continues from the cursor); a rule past its end has none.
      await tx.query(`UPDATE scheduler_tasks SET next_run_at=$2,last_run_at=$3,metadata_json=(metadata_json-'retry_after')||'{"blocked_reason":null}'::jsonb,updated_at=now() WHERE id=$1`, [candidate.id, nextMonitoringSlot(cfg, now)?.toISOString() ?? null, row.next_run_at]);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      // Keep the original slot so retry/restart cannot create a second daily operation.
      await tx.query(`UPDATE scheduler_tasks SET metadata_json=metadata_json||jsonb_build_object('blocked_reason',$2::text,'retry_after',$3::text),updated_at=now() WHERE id=$1`, [candidate.id, error.statusCode === 403 ? 'permission_changed' : 'monitoring_blocked', new Date(now.getTime()+60000).toISOString()]);
    }
  }).catch(async (error: unknown) => {
    failures.push(error);
    // The failed transaction rolled back. Back off separately, retaining the original
    // scheduled slot/day identity, so broken Projects cannot monopolize the first 25.
    await db.query(`UPDATE scheduler_tasks SET metadata_json=metadata_json||jsonb_build_object('blocked_reason','monitoring_error','retry_after',$2::text),updated_at=now() WHERE id=$1 AND next_run_at<=$3`,[candidate.id,new Date(now.getTime()+60000).toISOString(),now.toISOString()]).catch(error=>failures.push(error));
  });
  throwIfAnyFailed(failures, "Project monitoring scheduling");
  return due.length;
}
