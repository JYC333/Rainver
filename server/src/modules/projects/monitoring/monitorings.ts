/**
 * The identity of one Project monitoring (ADR 0039 §3, `project_information_monitorings`). A Project keeps any number,
 * identical ones too: each has its own active version, pause, schedule row (`scheduler_tasks`
 * `project_information_monitoring` keyed by the monitoring id) and collections, while the Project's daily budget, its
 * digest and the Source's synchronization are shared. Nothing here picks the first of several: a request that names
 * none while several exist is answered with the candidates, as `resolveGmailTaskTarget` does.
 */
import { randomUUID } from 'node:crypto';
import { ProjectMonitoringConfigSchema, type ProjectMonitoringConfig, type ProjectMonitoringSummary } from '@rainver/protocol';
import { HttpError, type Queryable } from '../../routeUtils/common.js';
import { MonitoringControlError } from './operationErrors.js';
import { MONITORING_TASK, monitoringRule } from '../../sources/monitoring/schedule.js';

export interface MonitoringRow {
  id: string;
  space_id: string;
  project_id: string;
  active_version_id: string | null;
  paused: number;
  created_by_user_id: string;
  created_at: string;
}

export const MONITORING_NOT_FOUND = 'Monitoring not found';

/** Live: confirmed (an active version), or its first configuration still waits for the Project owner. */
const LIVE_SQL = `(m.active_version_id IS NOT NULL OR EXISTS(SELECT 1 FROM project_information_monitoring_versions pv JOIN proposals pp ON pp.id=pv.proposal_id AND pp.space_id=pv.space_id
  WHERE pv.monitoring_id=m.id AND pv.space_id=m.space_id AND pp.status='pending' AND pp.proposal_type='project_information_monitoring_activation'))`;

/** The monitoring row under its own lock (callers hold the Project row lock first). Unknown ids read as not found. */
export async function lockMonitoring(db: Queryable, spaceId: string, projectId: string, monitoringId: string): Promise<MonitoringRow> {
  const row = (await db.query<MonitoringRow>(`SELECT * FROM project_information_monitorings WHERE id=$1 AND space_id=$2 AND project_id=$3 FOR UPDATE`, [monitoringId, spaceId, projectId])).rows[0];
  if (!row) throw new HttpError(404, MONITORING_NOT_FOUND);
  return row;
}
export async function readMonitoring(db: Queryable, spaceId: string, projectId: string, monitoringId: string): Promise<MonitoringRow> {
  const row = (await db.query<MonitoringRow>(`SELECT * FROM project_information_monitorings WHERE id=$1 AND space_id=$2 AND project_id=$3`, [monitoringId, spaceId, projectId])).rows[0];
  if (!row) throw new HttpError(404, MONITORING_NOT_FOUND);
  return row;
}
/** Which monitoring a version belongs to; a version retired by migration 0049 (no monitoring) reads as not found. */
export async function monitoringOfVersion(db: Queryable, spaceId: string, projectId: string, versionId: string): Promise<string> {
  const row = (await db.query<{ monitoring_id: string | null }>(`SELECT monitoring_id FROM project_information_monitoring_versions WHERE id=$1 AND space_id=$2 AND project_id=$3`, [versionId, spaceId, projectId])).rows[0];
  if (!row?.monitoring_id) throw new HttpError(404, 'Monitoring version not found');
  return row.monitoring_id;
}
/** The Project's live monitorings, oldest first. */
export async function liveMonitorings(db: Queryable, spaceId: string, projectId: string): Promise<MonitoringRow[]> {
  return (await db.query<MonitoringRow>(`SELECT m.* FROM project_information_monitorings m WHERE m.space_id=$1 AND m.project_id=$2 AND ${LIVE_SQL} ORDER BY m.created_at,m.id`, [spaceId, projectId])).rows;
}
export async function insertMonitoring(db: Queryable, spaceId: string, projectId: string, userId: string): Promise<MonitoringRow> {
  return (await db.query<MonitoringRow>(`INSERT INTO project_information_monitorings(id,space_id,project_id,active_version_id,paused,created_by_user_id,created_at,updated_at)
    VALUES($1,$2,$3,NULL,1,$4,now(),now()) RETURNING *`, [randomUUID(), spaceId, projectId, userId])).rows[0]!;
}

/** Content-free summaries of the Project's live monitorings (objective included: Project readers see it). */
export async function monitoringSummaries(db: Queryable, spaceId: string, projectId: string): Promise<ProjectMonitoringSummary[]> {
  const rows = (await db.query<MonitoringRow & { config_json: unknown; draft_config_json: unknown; next_run_at: string | Date | null; latest_run_status: string | null }>(
    `SELECT m.*,v.config_json,
            (SELECT d.config_json FROM project_information_monitoring_versions d WHERE d.monitoring_id=m.id AND d.space_id=m.space_id ORDER BY d.version DESC LIMIT 1) AS draft_config_json,
            t.next_run_at,
            (SELECT o.status FROM project_operations o WHERE o.space_id=m.space_id AND o.project_id=m.project_id AND o.progress_json->>'purpose'='information_monitoring'
                AND o.progress_json->>'monitoring_id'=m.id ORDER BY o.created_at DESC LIMIT 1) AS latest_run_status
       FROM project_information_monitorings m
       LEFT JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id
       LEFT JOIN scheduler_tasks t ON t.task_type=$3 AND t.task_key=m.id AND t.space_id=m.space_id
      WHERE m.space_id=$1 AND m.project_id=$2 AND ${LIVE_SQL} ORDER BY m.created_at,m.id`, [spaceId, projectId, MONITORING_TASK])).rows;
  return rows.map(row => {
    const active = row.config_json ? ProjectMonitoringConfigSchema.parse(row.config_json) : null;
    const shown = active ?? (row.draft_config_json ? ProjectMonitoringConfigSchema.parse(row.draft_config_json) : null);
    const rule = active ? monitoringRule(active) : null;
    return {
      id: row.id, objective: shown?.objective.slice(0, 200) ?? null,
      status: !row.active_version_id ? 'awaiting_confirmation' : row.paused ? 'paused' : 'active',
      active_version_id: row.active_version_id,
      next_run_at: row.active_version_id && !row.paused && rule && row.next_run_at ? new Date(row.next_run_at).toISOString() : null,
      rule, latest_run_status: row.latest_run_status, created_at: new Date(row.created_at).toISOString(),
    };
  });
}

export type MonitoringTarget =
  | { mode: 'new' }
  | { mode: 'change'; row: MonitoringRow }
  | { mode: 'choose'; code: 'monitoring_target_ambiguous' | 'monitoring_target_not_found' | 'monitoring_target_conflict'; message: string; candidates: ProjectMonitoringSummary[] };

/**
 * Which monitoring a proposal is about. `create_new` always drafts another one (identical configurations too);
 * `monitoring_id` changes exactly that one; naming neither changes the only one, drafts the first when there is none,
 * and with several returns the candidates to ask the person about. Callers hold the Project row lock.
 */
export async function resolveMonitoringTarget(db: Queryable, spaceId: string, projectId: string, input: { monitoring_id?: string; create_new?: true; expected_active_version_id: string | null }): Promise<MonitoringTarget> {
  const candidates = async () => monitoringSummaries(db, spaceId, projectId);
  if (input.create_new && input.monitoring_id) return { mode: 'choose', code: 'monitoring_target_conflict', message: 'Pass either monitoring_id (change that monitoring) or create_new (another one), not both.', candidates: await candidates() };
  if (input.create_new) {
    if (input.expected_active_version_id !== null) throw new MonitoringControlError(422, 'A new monitoring has no active version yet: pass expected_active_version_id null');
    return { mode: 'new' };
  }
  if (input.monitoring_id) {
    const row = (await db.query<MonitoringRow>(`SELECT * FROM project_information_monitorings WHERE id=$1 AND space_id=$2 AND project_id=$3 FOR UPDATE`, [input.monitoring_id, spaceId, projectId])).rows[0];
    if (!row) return { mode: 'choose', code: 'monitoring_target_not_found', message: 'No monitoring of this Project has that id. Copy an id from project.monitoring.read or the candidates; never compose one.', candidates: await candidates() };
    return { mode: 'change', row };
  }
  const live = await liveMonitorings(db, spaceId, projectId);
  if (!live.length) return { mode: 'new' };
  if (live.length === 1) return { mode: 'change', row: await lockMonitoring(db, spaceId, projectId, live[0]!.id) };
  return { mode: 'choose', code: 'monitoring_target_ambiguous', message: `This Project has ${live.length} monitorings. Ask the person whether to change one of them (pass its monitoring_id) or to add another one (pass create_new); never pick one yourself.`, candidates: await candidates() };
}
/**
 * A proposal whose target is not settled (several monitorings and none named, an unknown id, or both forms): nothing is
 * drafted. A 409 for direct callers; the Agent tool answers with `choice` so the person is asked which one.
 */
export class MonitoringTargetChoice extends MonitoringControlError {
  /** Content-free like `project.monitoring.read` (no objective): told apart by state, rule, last run and age. */
  readonly choice: { ok: false; error: string; message: string; candidates: Omit<ProjectMonitoringSummary, 'objective'>[] };
  constructor(target: Extract<MonitoringTarget, { mode: 'choose' }>) {
    super(409, target.message);
    this.choice = { ok: false, error: target.code, message: target.message, candidates: target.candidates.map(({ objective: _objective, ...candidate }) => candidate) };
  }
}

/**
 * The Project's day boundary and digest time a monitoring of this Project must use: those of its other confirmed
 * monitorings. The Project's local days, its one daily budget and its one daily digest are counted in one zone
 * (`config.timezone`) at one time, so a second monitoring with another day zone (or another digest time) would split
 * them; null when it is the only one. When each monitoring collects is not part of it: its collection rule
 * (`schedule.collection`) keeps its own zone, so one may collect on Tokyo time and another on New York time.
 */
export async function projectMonitoringClock(db: Queryable, spaceId: string, projectId: string, exceptMonitoringId: string | null): Promise<{ timezone: string; digest_time: string | null } | null> {
  const rows = (await db.query<{ config_json: unknown }>(`SELECT v.config_json FROM project_information_monitorings m JOIN project_information_monitoring_versions v ON v.id=m.active_version_id AND v.space_id=m.space_id
    WHERE m.space_id=$1 AND m.project_id=$2 AND ($3::varchar IS NULL OR m.id<>$3) ORDER BY m.created_at,m.id`, [spaceId, projectId, exceptMonitoringId])).rows;
  if (!rows.length) return null;
  const configs = rows.map(row => ProjectMonitoringConfigSchema.parse(row.config_json));
  return { timezone: configs[0]!.timezone, digest_time: configs.find(cfg => cfg.schedule)?.schedule?.digest_time ?? null };
}
export async function assertProjectMonitoringClock(db: Queryable, spaceId: string, projectId: string, monitoringId: string | null, config: ProjectMonitoringConfig): Promise<void> {
  const clock = await projectMonitoringClock(db, spaceId, projectId, monitoringId);
  if (!clock) return;
  if (clock.timezone !== config.timezone) throw new MonitoringControlError(422, `The Project's monitorings share one day boundary (timezone ${clock.timezone}): its local days, daily total and digest are counted in it. A collection rule may still name its own zone (schedule.collection.timezone)`);
  if (clock.digest_time && config.schedule && config.schedule.digest_time !== clock.digest_time) throw new MonitoringControlError(422, `The Project's monitorings share one digest time (${clock.digest_time}): the Project digest is delivered once a day`);
}
