import type { WorkDocRecoveryDto, WorkDocRecoveryReason } from "@rainver/protocol";
import { objectValue, type Queryable } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import type { ExecutionIdentity } from "./executionIdentity.js";
import type { WorkDocSettingsRow } from "./settings.js";

/**
 * What the system will do by itself about records that wait. The setting row
 * holds the one plan (`recovery_json`): when, for whom, as whose child and on
 * exactly which executor. The queued job is only an alarm: it reads the plan
 * under the row's lock, so a plan that was cleared or replaced (turned off,
 * cancelled, another executor, a newer organisation) leaves an earlier alarm
 * nothing to do.
 */
export const WORK_DOCS_RETRY_JOB_TYPE = "project_work_docs_retry";

export interface RecoveryPlan {
  state: "scheduled";
  reason: WorkDocRecoveryReason;
  due_at: string;
  user_id: string;
  /** The Run it continues, so it spends and is gated as that turn; null for a person's own request. */
  parent_run_id: string | null;
  identity: ExecutionIdentity;
  /** Availability checks made in a row so far. */
  checks: number;
}

/** Problems that can pass without anyone changing this Project's choice. Nothing is sent to find out. */
export const PASSING_PROBLEMS: ReadonlySet<string> = new Set([
  "provider_unavailable", "agent_unavailable", "agent_offline", "agent_runtime_unavailable", "agent_login_required", "agent_isolation_unsupported", "agent_egress_disabled", "agent_model_unavailable",
]);

/** A job refused unsent because a newer release changed the rules it was queued under: it failed at nothing, so it neither counts as a failure nor holds the next one back. */
export const RULES_CHANGED = "rules_changed";

const MINUTE = 60_000;
const CHECK_DELAYS = [10, 30, 60, 180, 360].map(minutes => minutes * MINUTE);
/** About a month of checks; after that the next change or request takes it up. */
export const MAX_CHECKS = 120;
export const checkDelay = (checks: number): number => CHECK_DELAYS[Math.min(checks, CHECK_DELAYS.length - 1)]!;

/** An alarm may ring this much before the time it was set for: the clocks of two servers differ. */
const EARLY_MS = MINUTE;
export const isDue = (at: string | null): boolean => at !== null && Date.parse(at) <= Date.now() + EARLY_MS;

export async function setAlarm(db: Queryable, input: { spaceId: string; userId: string; at: Date; payload: { project_id: string } | { backfill_id: string } }): Promise<void> {
  await new PgJobQueueRepository(db).enqueue({ job_type: WORK_DOCS_RETRY_JOB_TYPE, space_id: input.spaceId, user_id: input.userId, payload: input.payload, scheduled_at: input.at });
}

export function recoveryPlan(settings: Pick<WorkDocSettingsRow, "recovery_json">): RecoveryPlan | null {
  const value = objectValue(settings.recovery_json);
  return value.state === "scheduled" && typeof value.due_at === "string" && typeof value.user_id === "string" ? value as unknown as RecoveryPlan : null;
}

export function recoveryDto(settings: Pick<WorkDocSettingsRow, "recovery_json">): WorkDocRecoveryDto | null {
  const plan = recoveryPlan(settings);
  if (plan) return { state: "scheduled", reason: plan.reason, next_at: plan.due_at };
  const value = objectValue(settings.recovery_json);
  return value.state === "stopped" ? { state: "stopped", reason: value.reason as WorkDocRecoveryReason, next_at: null } : null;
}

/** The caller holds the setting row. */
async function writeRecovery(db: Queryable, spaceId: string, projectId: string, value: object | null): Promise<void> {
  await db.query(`UPDATE project_work_doc_settings SET recovery_json=$3::jsonb WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId, value ? JSON.stringify(value) : null]);
}

export const clearRecovery = (db: Queryable, spaceId: string, projectId: string) => writeRecovery(db, spaceId, projectId, null);
export const stopRecovery = (db: Queryable, spaceId: string, projectId: string, reason: WorkDocRecoveryReason) => writeRecovery(db, spaceId, projectId, { state: "stopped", reason });

/** Makes this the Project's one plan and sets its alarm. The caller holds the setting row. */
export async function scheduleRecovery(db: Queryable, spaceId: string, projectId: string, plan: Omit<RecoveryPlan, "state" | "due_at" | "checks"> & { checks?: number; at: Date }): Promise<string> {
  const { at, ...rest } = plan;
  await writeRecovery(db, spaceId, projectId, { state: "scheduled", checks: 0, ...rest, due_at: at.toISOString() } satisfies RecoveryPlan);
  await setAlarm(db, { spaceId, userId: plan.user_id, at, payload: { project_id: projectId } });
  return at.toISOString();
}

/** Plans the next look at whether the chosen executor can be used again, later each time and not for ever. */
export async function scheduleCheck(db: Queryable, spaceId: string, projectId: string, plan: Pick<RecoveryPlan, "user_id" | "parent_run_id" | "identity" | "checks">): Promise<void> {
  if (plan.checks >= MAX_CHECKS) return stopRecovery(db, spaceId, projectId, "unavailable");
  await scheduleRecovery(db, spaceId, projectId, { ...plan, reason: "unavailable", at: new Date(Date.now() + checkDelay(plan.checks)) });
}

/**
 * What an automatic organisation would still find: whether anything waits at
 * all (`any`: or is claimed by a job that may give it back), whether something
 * can be taken now — with `leftByJobId`, something already recorded when that job was queued — (`due`; `backfilled`:
 * found in history), and when the next record that failed may be offered again.
 */
export async function waitingEntries(db: Queryable, settings: Pick<WorkDocSettingsRow, "space_id" | "project_id" | "history_boundary_at">, leftByJobId: string | null = null): Promise<{ any: boolean; due: boolean; backfilled: boolean; retryAt: Date | null }> {
  const row = (await db.query<{ any: boolean; due: boolean; backfilled: boolean; retry_at: Date | null }>(
    `SELECT count(*) > 0 AS any, COALESCE(bool_or(ready AND ($4::varchar IS NULL OR created_at < (SELECT j.created_at FROM project_work_doc_jobs j WHERE j.id=$4))), false) AS due,
            COALESCE(bool_or(ready AND source_kind='backfill'), false) AS backfilled, min(retry_after) FILTER (WHERE retry_after > now()) AS retry_at
       FROM (SELECT e.source_kind, e.created_at, e.retry_after, e.status='pending' AND (e.retry_after IS NULL OR e.retry_after <= now()) AS ready FROM project_work_doc_entries e
              WHERE e.space_id=$1 AND e.project_id=$2 AND e.audience='project' AND e.status IN ('pending','claimed')
                AND (e.source_kind <> 'conversation' OR e.source_occurred_at >= $3::timestamptz)) waiting`,
    [settings.space_id, settings.project_id, settings.history_boundary_at, leftByJobId],
  )).rows[0]!;
  return { any: row.any, due: row.due, backfilled: row.backfilled, retryAt: row.retry_at ? new Date(row.retry_at) : null };
}
