import type { WorkDocRecoveryReason } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { JobHandlerRegistry } from "../jobs/handlerRegistry.js";
import { HttpError, objectValue, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { readRunRecord } from "../runs/runRecordRead.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { runModelFallback } from "../runs/runtimeModelFallback.js";
import { workDocsAgentJob } from "./agentDispatch.js";
import { agentRunOutput } from "./agentRun.js";
import { BACKFILL_OUTPUT_CONTRACT, assertFrozenBackfill, continueBackfill, settleBackfill } from "./backfill.js";
import { openBackfills, readBackfill } from "./backfillPlan.js";
import { CONSOLIDATION_ANSWER_CONTRACTS, admitConsolidation, lockConsolidation, settleConsolidation } from "./consolidation.js";
import { executionIdentity, sameIdentity } from "./executionIdentity.js";
import { resolveWorkDocsExecution } from "./executor.js";
import {
  JOB_COLUMNS, WORK_DOCS_RECONCILE_JOB_TYPE, activeJob, authorizeWorkDocsJob, deferredTrigger, finishJob, lockWorkDocsAuthority, releaseJobClaim, settleWorkDocsJob, watchWorkDocsRun, type WorkDocJobRow,
} from "./jobAuthority.js";
import {
  PASSING_PROBLEMS, RULES_CHANGED, WORK_DOCS_RETRY_JOB_TYPE, clearRecovery, isDue, recoveryPlan, scheduleCheck, scheduleRecovery, stopRecovery, waitingEntries,
} from "./recovery.js";
import { loadWorkDocSettings, type WorkDocSettingsRow } from "./settings.js";

/**
 * Applies the result an Agent's succeeded Run left, once: the job row, locked
 * and still active, is what makes it so. The Run only returned text; what is
 * written passes the same contract, whole-batch check and writers as a
 * provider's answer. No valid result ends the job as failed, with an attempt
 * counted against its entries; a refused one ends it without.
 */
async function applyAgentResult(tx: Queryable, spaceId: string, jobId: string, runId: string): Promise<void> {
  const run = await readRunRecord(tx, spaceId, runId);
  const job = run && workDocsAgentJob(run);
  const refuse = async (errorCode: string, countAttempt: boolean) => {
    await releaseJobClaim(tx, spaceId, jobId, { countAttempt });
    await finishJob(tx, spaceId, jobId, "failed", { errorCode });
  };
  if (!run || !job || job.frozen.job_id !== jobId) return refuse("work_docs_rejected", false);
  const asked = objectValue(objectValue(run.contract_snapshot_json).structured_output_json).schema;
  const contract = job.kind === "consolidate" ? CONSOLIDATION_ANSWER_CONTRACTS.find(item => item.schema_id === asked) : BACKFILL_OUTPUT_CONTRACT;
  const output = contract ? agentRunOutput(run, contract) : null;
  if (!output) return refuse("invalid_output", job.kind === "consolidate");
  // The runtime itself said another model answered (ADR 0037): on a model chosen here, that is not the result asked for.
  if (job.frozen.agent_model && await runModelFallback(tx, { spaceId, runId, lock: true })) return refuse("agent_model_replaced", job.kind === "consolidate");
  if (job.kind === "consolidate") {
    await settleConsolidation(tx, job.facts, job.frozen, await lockConsolidation(tx, job.facts, jobId), output);
    return;
  }
  try {
    await authorizeWorkDocsJob(tx, job.facts, job.frozen, undefined, { settingsLock: "update" });
    await assertFrozenBackfill(tx, job.facts, job.frozen);
  } catch (error) {
    if (error instanceof HttpError && [403, 404, 409, 422].includes(error.statusCode)) return refuse("batch_changed", false);
    throw error;
  }
  await settleBackfill(tx, job.facts, job.frozen, output);
}

/** Automatic retries in a row before the work waits for the next change or a person's request. */
export const MAX_AUTOMATIC_RETRIES = 5;
const RETRY_DELAYS_MS = [10, 60, 360, 1440, 1440].map(minutes => minutes * 60_000);
/** Past every entry's own retry time and the failure cooldown, which the admission checks again. */
const RETRY_MARGIN_MS = 30_000;

/** Whose turn an automatic organisation goes on as: the one the Run answered to, so a long chain of them stays one step below it. */
export async function lineageParent(tx: Queryable, spaceId: string, runId: string): Promise<string> {
  return (await tx.query<{ id: string }>(`SELECT COALESCE(parent_run_id, id) AS id FROM runs WHERE space_id=$1 AND id=$2`, [spaceId, runId])).rows[0]?.id ?? runId;
}

/**
 * Has the organiser take up again what a failed (or incomplete) organisation
 * left, later and later, so nobody has to notice or repair it. Bounded: at most
 * `MAX_AUTOMATIC_RETRIES` jobs in a row on the same account, model and runtime
 * without a success, each an ordinary admission in the same turn's lineage —
 * same payer, budget and origin gates. It is only a plan on the setting row,
 * for exactly the executor that failed; a change somebody made meanwhile
 * (`settings_changed`) already has its own and keeps it.
 */
async function planRetry(tx: Queryable, settings: WorkDocSettingsRow, job: WorkDocJobRow, parentRunId: string, outcome: "failed" | "incomplete"): Promise<string | null> {
  const { space_id: spaceId, project_id: projectId } = settings;
  if (recoveryPlan(settings)?.reason === "settings_changed") return null;
  const waiting = await waitingEntries(tx, settings);
  if (!waiting.any) { await clearRecovery(tx, spaceId, projectId); return null; }
  // A job queued before its executor was recorded cannot say what its retry may run on, so nobody's permission is assumed.
  if (!job.route_hash || !job.credential_hash) { await stopRecovery(tx, spaceId, projectId, "execution_changed"); return null; }
  const identity = { route: job.route_hash, credential: job.credential_hash };
  let delay = Math.max(RETRY_DELAYS_MS[0]!, (waiting.retryAt?.getTime() ?? 0) - Date.now());
  if (outcome === "failed") {
    const failures = Number((await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND kind='consolidate' AND status='failed' AND error_code IS DISTINCT FROM '${RULES_CHANGED}' AND route_hash=$3 AND credential_hash=$4
         AND created_at > COALESCE((SELECT max(created_at) FROM project_work_doc_jobs WHERE space_id=$1 AND project_id=$2 AND kind='consolidate' AND status='succeeded'), '-infinity'::timestamptz)
         AND created_at >= COALESCE($5::timestamptz, '-infinity'::timestamptz)`,
      [spaceId, projectId, identity.route, identity.credential, settings.automation_since],
    )).rows[0]!.n);
    if (failures > MAX_AUTOMATIC_RETRIES) { await stopRecovery(tx, spaceId, projectId, "attempts_exhausted"); return null; }
    delay = RETRY_DELAYS_MS[Math.max(failures, 1) - 1]!;
  }
  return scheduleRecovery(tx, spaceId, projectId, { reason: outcome, user_id: job.requested_by_user_id, parent_run_id: parentRunId, identity, at: new Date(Date.now() + delay + RETRY_MARGIN_MS) });
}

/**
 * The Project's plan came due: everything it stands on is asked again, under
 * the setting row's lock, before anything is sent.
 * - No plan any more (turned off, taken up, cancelled) or a later one: nothing.
 * - The person no longer writes the active Project: it stops.
 * - The model or Agent cannot be used: looked at again later, nothing sent.
 * - Another account, key, model or runtime would now be used than the one it
 *   was for: it stops, whatever it was. What was allowed on one never moves to
 *   another by itself; the records wait for somebody to ask again, or for a new
 *   turn's own key change.
 * - Otherwise one ordinary organisation, which plans what remains itself.
 */
export async function carryOutRecovery(db: Queryable, spaceId: string, projectId: string): Promise<Record<string, unknown>> {
  return withQueryableTransaction(db, async tx => {
    const known = await loadWorkDocSettings(tx, spaceId, projectId);
    const planned = known && recoveryPlan(known);
    if (!planned) return { skipped: "nothing_planned" };
    const authority = await lockWorkDocsAuthority(tx, spaceId, projectId, planned.user_id);
    const settings = (await loadWorkDocSettings(tx, spaceId, projectId, { lock: "update" }))!;
    const plan = recoveryPlan(settings);
    if (!plan || plan.user_id !== planned.user_id) return { skipped: "superseded" };
    if (!isDue(plan.due_at)) return { skipped: "not_due" };
    const stop = async (reason: WorkDocRecoveryReason) => { await stopRecovery(tx, spaceId, projectId, reason); return { outcome: "stopped", reason }; };
    if (!settings.enabled) { await clearRecovery(tx, spaceId, projectId); return { skipped: "disabled" }; }
    if (authority !== "ok") return stop("not_allowed");
    const later = async (delayMs: number) => ({ outcome: "waiting", next_at: await scheduleRecovery(tx, spaceId, projectId, { ...plan, at: new Date(Date.now() + delayMs) }) });
    const resolved = await resolveWorkDocsExecution(tx, settings, plan.user_id, { lock: true });
    if (!resolved.ok) {
      if (!PASSING_PROBLEMS.has(resolved.problem)) return stop("unavailable");
      await scheduleCheck(tx, spaceId, projectId, { ...plan, checks: plan.checks + 1 });
      return { outcome: resolved.problem };
    }
    const identity = await executionIdentity(tx, settings);
    if (identity?.route !== plan.identity.route) return stop("execution_changed");
    if (identity.credential !== plan.identity.credential) return stop("credential_changed");
    const admitted = await admitConsolidation(tx, { spaceId, projectId, requesterUserId: plan.user_id, trigger: { kind: "recovery", parentRunId: plan.parent_run_id } });
    if (admitted.outcome === "queued") return { outcome: "queued", job_id: admitted.jobId };
    if (admitted.outcome === "already_active" || admitted.outcome === "cooling_down") return later(RETRY_DELAYS_MS[0]!);
    if (admitted.outcome === "agent_unavailable") { await scheduleCheck(tx, spaceId, projectId, { ...plan, checks: plan.checks + 1 }); return { outcome: admitted.outcome }; }
    // Kept on the running job (`deferred`), or nothing can be taken now: only a record with a later time of its own is worth another look.
    const { retryAt } = await waitingEntries(tx, settings);
    if (admitted.outcome === "nothing_pending" && retryAt) return later(Math.max(retryAt.getTime() - Date.now(), 0) + RETRY_MARGIN_MS);
    await clearRecovery(tx, spaceId, projectId);
    return { outcome: admitted.outcome };
  });
}

/** What history gave the Project is organised once its backfill has nothing more to read now, in the lineage of that request. */
async function organiseBackfilled(tx: Queryable, settings: WorkDocSettingsRow, userId: string, parentRunId: string): Promise<string> {
  if (!(await waitingEntries(tx, settings)).backfilled) return "none";
  const admitted = await admitConsolidation(tx, { spaceId: settings.space_id, projectId: settings.project_id, requesterUserId: userId, trigger: { kind: "follow_up", parentRunId } });
  return admitted.outcome === "queued" ? admitted.jobId! : admitted.outcome;
}

/** A backfill's own time came: its next batch, or what it found when it turns out to have read everything. */
export async function carryOutBackfill(db: Queryable, spaceId: string, backfillId: string): Promise<Record<string, unknown>> {
  return withQueryableTransaction(db, async tx => {
    const outcome = await continueBackfill(tx, spaceId, backfillId, { due: true });
    const row = outcome === "completed" ? await readBackfill(tx, spaceId, backfillId) : null;
    if (!row?.root_run_id) return { outcome };
    const settings = (await loadWorkDocSettings(tx, spaceId, row.project_id))!;
    return { outcome, follow_up: await organiseBackfilled(tx, settings, row.requested_by_user_id, row.root_run_id) };
  });
}

/** The next batch of the Project's earliest unfinished backfill that can go on now. */
async function startNextBatch(tx: Queryable, spaceId: string, projectId: string): Promise<string | null> {
  for (const row of await openBackfills(tx, spaceId, projectId)) {
    if (await continueBackfill(tx, spaceId, row.id, { due: true }) === "queued") return (await readBackfill(tx, spaceId, row.id))!.current_job_id;
  }
  return null;
}

/**
 * Observes a work-document Run that went terminal: settles its job when the
 * finalizer did not (failure, cancel, orphan, an Agent's result still to be
 * applied), then starts at most one next job, marked on this one so it happens
 * once:
 *
 * - for a request made while the job ran (`deferred_trigger`), as that
 *   request — a child of the turn that asked, or the person who asked — so it
 *   is billed and gated as theirs, never as this job's requester;
 * - else the next batch of an unfinished backfill;
 * - else what history gave the Project, once a backfill is read;
 * - else, after an organisation that got somewhere, the records it had no room
 *   for: each such step leaves fewer of them, so it ends by itself.
 *
 * A request made meanwhile goes on only on what it was made for: once the
 * account, model or runtime differs it becomes a plan, which waits for that one
 * or stops, stated. The last two go on as the finished job's turn, so only
 * while the Project's choice is still what that job ran on. What a failed or incomplete
 * organisation left, or one that may not go on at once, is planned for later
 * (`planRetry`), which asks that again. One a person stopped is not taken up again by itself. A Run
 * still going is looked at again later (`watchWorkDocsRun`). Idempotent per Run.
 */
export async function reconcileWorkDocsRun(db: Queryable, spaceId: string, runId: string): Promise<Record<string, unknown>> {
  return withQueryableTransaction(db, async tx => {
    const job = (await tx.query<WorkDocJobRow>(`SELECT ${JOB_COLUMNS} FROM project_work_doc_jobs WHERE space_id=$1 AND run_id=$2`, [spaceId, runId])).rows[0];
    if (!job) return { skipped: "no_job" };
    const projectId = job.project_id;
    // The module's lock order: the Project, then its setting row, then the job (as admission and attempts take them).
    await tx.query(`SELECT 1 FROM projects WHERE space_id=$1 AND id=$2 FOR SHARE`, [spaceId, projectId]);
    await lockWorkDocsAuthority(tx, spaceId, projectId, job.requested_by_user_id);
    await lockProjectMailConsents(tx, spaceId, projectId);
    await loadWorkDocSettings(tx, spaceId, projectId, { lock: "update" });
    const settled = await settleWorkDocsJob(tx, spaceId, job.id);
    if (settled === "active") { await watchWorkDocsRun(tx, spaceId, job.requested_by_user_id, runId); return { skipped: "run_active" }; }
    if (settled === "result_ready") await applyAgentResult(tx, spaceId, job.id, runId);
    const current = (await tx.query<{ status: string; error_code: string | null; result_json: unknown }>(
      `SELECT status, error_code, result_json FROM project_work_doc_jobs WHERE space_id=$1 AND id=$2 FOR UPDATE`, [spaceId, job.id],
    )).rows[0]!;
    const result = objectValue(current.result_json);
    if (result.follow_up !== undefined) return { job_id: job.id, settled };
    const settings = (await loadWorkDocSettings(tx, spaceId, projectId))!;
    const deferred = deferredTrigger(result);
    const parentRunId = await lineageParent(tx, spaceId, runId);
    const succeeded = current.status === "succeeded";
    let followUp = "none", retryAt: string | null = null;
    const identity = await executionIdentity(tx, settings);
    if (deferred && settings.enabled && !sameIdentity(deferred.identity, identity)) {
      // A change somebody made of the setting has its own plan already, on the new choice.
      if (recoveryPlan(settings)?.reason !== "settings_changed" && (await waitingEntries(tx, settings)).any) {
        if (deferred.identity) await scheduleRecovery(tx, spaceId, projectId, { reason: "incomplete", user_id: deferred.user_id, parent_run_id: deferred.kind === "run" ? deferred.run_id : null, identity: deferred.identity, at: new Date() });
        else await stopRecovery(tx, spaceId, projectId, "execution_changed");
      }
      followUp = "planned";
    } else if (deferred) {
      // The asker's own turn (or request), checked now as at any admission.
      const admitted = await admitConsolidation(tx, deferred.kind === "run"
        ? { spaceId, projectId, requesterUserId: deferred.user_id, trigger: { kind: "follow_up", parentRunId: deferred.run_id } }
        : { spaceId, projectId, requesterUserId: deferred.user_id, trigger: { kind: "deferred_request" } });
      followUp = admitted.outcome === "queued" ? admitted.jobId! : admitted.outcome;
    }
    // A stop a person asked for leaves no plan behind, whatever started the job; a change of the setting they made since is its own request.
    if (job.kind === "consolidate" && current.status === "cancelled" && current.error_code === "run_cancelled" && !deferred && recoveryPlan(settings)?.reason !== "settings_changed") await stopRecovery(tx, spaceId, projectId, "cancelled");
    let started = Boolean(deferred) && !["nothing_pending", "cooling_down", "planned"].includes(followUp) && (await activeJob(tx, spaceId, projectId)) !== null;
    if (!started) {
      const batch = await startNextBatch(tx, spaceId, projectId);
      if (batch) { followUp = batch; started = true; }
    }
    // One that will not go on by itself leaves what it found to be organised like one that is read.
    const given = job.kind === "backfill" && (succeeded || (current.status === "failed" && job.backfill_id && (await readBackfill(tx, spaceId, job.backfill_id))?.status === "stopped"));
    const sameExecutor = sameIdentity(job.route_hash && job.credential_hash ? { route: job.route_hash, credential: job.credential_hash } : null, identity);
    if (!started && given && sameExecutor) followUp = await organiseBackfilled(tx, settings, job.requested_by_user_id, parentRunId);
    if (!started && given && !sameExecutor && (await waitingEntries(tx, settings)).backfilled) retryAt = await planRetry(tx, settings, job, parentRunId, "incomplete");
    if (job.kind === "consolidate") {
      const progress = ["applied", "updated", "unplaced", "skipped"].some(key => Number(result[key] ?? 0) > 0);
      const left = !started && succeeded && progress && (await waitingEntries(tx, settings, job.id)).due;
      if (left && sameExecutor) {
        const admitted = await admitConsolidation(tx, { spaceId, projectId, requesterUserId: job.requested_by_user_id, trigger: { kind: "follow_up", parentRunId } });
        followUp = admitted.outcome === "queued" ? admitted.jobId! : admitted.outcome;
      }
      // Another organisation started here plans what it leaves itself; the next batch of a backfill does not.
      const organising = (await activeJob(tx, spaceId, projectId))?.kind === "consolidate";
      const incomplete = succeeded && ((left && !sameExecutor) || (await waitingEntries(tx, settings)).retryAt !== null);
      if ((current.status === "failed" || incomplete) && !organising) retryAt = await planRetry(tx, settings, job, parentRunId, incomplete ? "incomplete" : "failed");
    }
    await tx.query(
      `UPDATE project_work_doc_jobs SET result_json = COALESCE(result_json, '{}'::jsonb) || jsonb_build_object('follow_up', $3::text, 'retry_at', $4::text) WHERE space_id=$1 AND id=$2`,
      [spaceId, job.id, followUp, retryAt],
    );
    return { job_id: job.id, settled, follow_up: followUp };
  });
}

export function registerProjectWorkDocsJobs(registry: JobHandlerRegistry, config: ServerConfig): void {
  const text = (value: unknown) => typeof value === "string" && value ? value : null;
  registry.register(WORK_DOCS_RETRY_JOB_TYPE, async job => {
    if (!config.databaseUrl) throw new Error("Canonical database required");
    const db = getDbPool(config.databaseUrl), projectId = text(job.payload.project_id), backfillId = text(job.payload.backfill_id);
    if (projectId) return carryOutRecovery(db, job.space_id, projectId);
    if (backfillId) return carryOutBackfill(db, job.space_id, backfillId);
    // One queued by an earlier release names a Run only: nothing says which executor it was allowed on, so it does nothing.
    return { skipped: "unknown_authority" };
  });
  registry.register(WORK_DOCS_RECONCILE_JOB_TYPE, async job => {
    if (!config.databaseUrl) throw new Error("Canonical database required");
    const runId = text(job.payload.run_id);
    if (!runId) throw new Error(`${WORK_DOCS_RECONCILE_JOB_TYPE} requires run_id`);
    return reconcileWorkDocsRun(getDbPool(config.databaseUrl), job.space_id, runId);
  });
}
