/**
 * An Automation's run records (ADR 0040, `access/workRuns.ts`): started where its fire creates the `automation_runs` row,
 * finished where its native target completes or its Agent/Workflow Run reaches a terminal state. What it wrote is read
 * from that run only: a native target's own counts and ids, an Agent Run's artifacts. A policy decision, a proposal still
 * awaiting a decision, or an earlier version's run is never taken as a write.
 */
import type { Queryable } from "../routeUtils/common.js";

const trigger = (type: string | null | undefined) => type === "manual" ? "manual" as const : "scheduled" as const;

async function automationOf(db: Queryable, automationRunId: string) {
  return (await db.query<{ space_id: string; automation_id: string; trigger_type: string; run_id: string | null }>(
    `SELECT a.space_id,ar.automation_id,ar.trigger_type,ar.run_id FROM automation_runs ar JOIN automations a ON a.id=ar.automation_id WHERE ar.id=$1`, [automationRunId])).rows[0] ?? null;
}

export async function automationRunStarted(db: Queryable, automationRunId: string): Promise<void> {
  const { recordSafely } = await import("../access/workRuns.js");
  await recordSafely(db, () => runStarted(db, automationRunId));
}
async function runStarted(db: Queryable, automationRunId: string): Promise<void> {
  const row = await automationOf(db, automationRunId);
  if (!row) return;
  const { workRunStarted } = await import("../access/workRuns.js");
  await workRunStarted(db, { spaceId: row.space_id, category: "automation", itemId: row.automation_id, trigger: trigger(row.trigger_type),
    runKey: `automation_run:${automationRunId}`, runId: row.run_id });
}

const COUNT_KEYS = ["item_count", "created", "finding_count", "created_count", "new_count"] as const;
const ID_KEYS = ["digest_id", "artifact_id", "proposal_packet_id", "report_artifact_id"] as const;

/** A native target's outcome from its own result: counts or ids it produced (written), or none (checked, nothing). */
export async function automationNativeRunFinished(db: Queryable, automationRunId: string, status: "succeeded" | "degraded" | "failed" | "skipped",
  result: Record<string, unknown> | null | undefined, error: Record<string, unknown> | null | undefined): Promise<void> {
  const { recordSafely } = await import("../access/workRuns.js");
  await recordSafely(db, () => nativeFinished(db, automationRunId, status, result, error));
}
async function nativeFinished(db: Queryable, automationRunId: string, status: "succeeded" | "degraded" | "failed" | "skipped",
  result: Record<string, unknown> | null | undefined, error: Record<string, unknown> | null | undefined): Promise<void> {
  const row = await automationOf(db, automationRunId);
  if (!row) return;
  const wrote = !!result && (COUNT_KEYS.some((key) => typeof result[key] === "number" && (result[key] as number) > 0) || ID_KEYS.some((key) => typeof result[key] === "string" && !!result[key]));
  // A real no match only when the target itself reported checking and finding none (a count of 0); a skip, or a success
  // that says nothing about what it found, is no evidence either way.
  const checkedNone = !!result && COUNT_KEYS.some((key) => result[key] === 0);
  const outcome = status === "failed" ? "failed" as const : wrote ? "wrote" as const : status === "succeeded" && checkedNone ? "no_match" as const : "unverified" as const;
  const code = typeof error?.error_code === "string" ? error.error_code : typeof error?.code === "string" ? error.code : "automation_run_failed";
  const { workRunFinished } = await import("../access/workRuns.js");
  await workRunFinished(db, { spaceId: row.space_id, category: "automation", itemId: row.automation_id, trigger: trigger(row.trigger_type),
    runKey: `automation_run:${automationRunId}`, runId: null, outcome, failureCode: outcome === "failed" ? code : null });
}

/** An Agent or Workflow Run an Automation started reached a terminal state: its artifacts are what it wrote. */
export async function automationAgentRunTerminal(db: Queryable, run: { id: string; status: string; error_json?: unknown }): Promise<void> {
  const { recordSafely } = await import("../access/workRuns.js");
  await recordSafely(db, () => agentRunTerminal(db, run));
}
async function agentRunTerminal(db: Queryable, run: { id: string; status: string; error_json?: unknown }): Promise<void> {
  const rows = (await db.query<{ id: string }>(`SELECT id FROM automation_runs WHERE run_id=$1`, [run.id])).rows;
  if (!rows.length) return;
  // An orphaned Run (its host lost) is terminal too: a failure, so its record never stays running.
  const failed = run.status === "failed" || run.status === "cancelled" || run.status === "timed_out" || run.status === "orphaned";
  const succeeded = run.status === "succeeded" || run.status === "degraded";
  if (!failed && !succeeded) return;
  const wrote = succeeded && (await db.query(`SELECT 1 FROM artifacts WHERE run_id=$1 LIMIT 1`, [run.id])).rows.length > 0;
  const error = (run.error_json ?? {}) as { error_code?: unknown };
  const code = typeof error.error_code === "string" ? error.error_code : run.status === "cancelled" ? "automation_run_cancelled" : run.status === "orphaned" ? "automation_run_orphaned" : "automation_run_failed";
  const { workRunFinished } = await import("../access/workRuns.js");
  for (const { id } of rows) {
    const row = await automationOf(db, id);
    if (!row) continue;
    // An Agent task's success with no artifact has no evidence of a write either way.
    await workRunFinished(db, { spaceId: row.space_id, category: "automation", itemId: row.automation_id, trigger: trigger(row.trigger_type),
      runKey: `automation_run:${id}`, runId: run.id, outcome: failed ? "failed" : wrote ? "wrote" : "unverified", failureCode: failed ? code : null });
  }
}
