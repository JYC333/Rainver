import { randomUUID } from "node:crypto";
import { getDbPool } from "../../db/pool.js";
import type { ServerConfig } from "../../config.js";
import { bestEffortStep, objectValue, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import { PgRouteDecisionRepository } from "../routing/repository.js";
import { EvolutionSignalEmitter } from "../evolution/signalEmitters.js";
import { contractRecord } from "./contractSnapshot.js";
import { isManagedFailFastRun } from "../policy/managedExecutionPolicy.js";
import { PgRunRepository, type RunRecord } from "./repository.js";
import type { RunEvaluationRecord, RunAttemptRecord } from "./runRepositoryTypes.js";
import { EXECUTION_CONTROLLER_LOST, isRetryableRunErrorCode, RESUME_SESSION_REFUSAL_CODES, SUBSCRIPTION_QUOTA_EXHAUSTED, TASK_DRY_RUN_UNSUPPORTED } from "./retryPolicy.js";
import { prepareQuotaRecovery } from "../rooms/quotaRecovery.js";
import { holdInterruptedRun } from "../rooms/quotaGate.js";
import { dropInterruptedSession } from "./interruptedSession.js";
import { interruptedSessionLost, runInterruption } from "./runInterruption.js";

const DEFAULT_MAX_RUN_ATTEMPTS = 2;
const MAX_CONTROLLER_RECOVERIES = 3;

export interface RunSupervisorPort {
  supervise(input: {
    run: RunRecord;
    attempt_number: number;
    evaluation: Pick<RunEvaluationRecord, "failure_reason_code" | "outcome_status">;
  }): Promise<SupervisorDecision | null>;
}

export interface SupervisorDecision {
  decision: "retry_same_route" | "retry_fallback_route" | "human_review" | "budget_exceeded" | "cancelled";
  reason_code: string;
  attempt_number: number;
  total_estimated_cost_usd: number | null;
  max_cost_usd: number | null;
}

interface AttemptRow extends RunAttemptRecord {
  supervisor_decision_id?: string | null;
}

export class PgRunSupervisor implements RunSupervisorPort {
  constructor(
    private readonly db: Queryable,
    private readonly signalEmitter: EvolutionSignalEmitter | null = null,
  ) {}

  static fromConfig(config: ServerConfig): PgRunSupervisor | null {
    if (!config.databaseUrl) return null;
    const db = getDbPool(config.databaseUrl);
    return new PgRunSupervisor(db, new EvolutionSignalEmitter(db));
  }

  async supervise(input: {
    run: RunRecord;
    attempt_number: number;
    evaluation: Pick<RunEvaluationRecord, "failure_reason_code" | "outcome_status">;
  }): Promise<SupervisorDecision | null> {
    if (input.run.run_role === "coordinator") return null;
    // A bounded ProviderTask Run is retried by its own `provider_task_run`
    // job and key pool, and is never redispatched as an `agent_run`; the
    // requeue below would hand it to the Agent executor.
    if (input.run.execution_kind === "provider_task") return null;
    if (errorCodeFromRun(input.run) === TASK_DRY_RUN_UNSUPPORTED) return null;
    // A refused resume repeats on every attempt of this Run (ADR 0036 §15): left terminal, never parked for review.
    // The exception is a session the Run itself opened before it was interrupted: it is given up and the retry starts fresh.
    const failureCodes = [input.evaluation.failure_reason_code, errorCodeFromRun(input.run)];
    const resumeRefused = failureCodes.some((code) => code && RESUME_SESSION_REFUSAL_CODES.has(code));
    if (resumeRefused && !interruptedSessionLost(input.run.model_override_json, failureCodes)) return null;
    if (!isSupervisableStatus(input.run.status)) return null;
    // A failed replacement may already have called tools in its new session.
    // Leave it terminal so thread settlement restores the source session
    // and the existing conversation recovery surface can show the failure.
    const override = objectValue(input.run.model_override_json);
    if (override.wechat_reply === true
      || typeof objectValue(override.host_thread).handoff_candidate === "string"
      || typeof override.automatic_handoff_for === "string") return null;
    const managedFailFast = isManagedFailFastRun(input.run);
    const interactiveChat = isInteractiveChatRun(input.run);

    return withQueryableTransaction(this.db, async (db) => {
      const repository = new PgRunRepository(db);
      // The snapshot was read before any lock. Another finalizer may have
      // supervised this failure already and requeued the Run, in which case
      // the latest attempt is the next one and has not failed at all: a
      // decision written against it now would swallow its real supervision.
      const current = await db.query<{ status: string; contract_snapshot_json: unknown; model_override_json: unknown; host_task_thread_id: string | null }>(
        `SELECT status, contract_snapshot_json, model_override_json, host_task_thread_id FROM runs WHERE space_id = $1 AND id = $2 FOR UPDATE`,
        [input.run.space_id, input.run.id],
      );
      const currentStatus = current.rows[0]?.status;
      if (!currentStatus || !isSupervisableStatus(currentStatus)) return null;
      // The integration Job owns recovery. A generic Run retry would reuse
      // the finished Host thread after prepare moved the integration forward.
      if (contractRecord(current.rows[0]?.contract_snapshot_json).workspace_merge_change_set_id) return null;
      const attempt = await ensureAttempt(db, input.run);
      // A newer attempt may already have failed as well. Status alone
      // cannot tie this evaluation to the physical execution it describes.
      if (attempt.attempt_number !== input.attempt_number) return null;
      const existing = await db.query<{ id: string }>(
        `SELECT id
           FROM run_supervisor_decisions
          WHERE space_id = $1 AND attempt_id = $2
          LIMIT 1`,
        [input.run.space_id, attempt.id],
      );
      if (existing.rows[0]) return null;

      const cost = await db.query<{ total_cost_usd: string | number | null }>(
        `SELECT sum(estimated_cost_usd)::numeric AS total_cost_usd
           FROM token_usage_events
          WHERE space_id = $1 AND run_id = $2`,
        [input.run.space_id, input.run.id],
      );
      const totalCost = numberOrNull(cost.rows[0]?.total_cost_usd);
      const maxCost = maxCostForRun(input.run);
      const reasonCode = input.evaluation.failure_reason_code
        ?? errorCodeFromRun(input.run)
        ?? "run_failed";
      if (reasonCode === SUBSCRIPTION_QUOTA_EXHAUSTED) await keepRefusalOnAttempt(db, input.run, attempt.id);
      const attemptNumber = attempt.attempt_number;
      const { maxAttempts, controllerLosses, explicitCap } = await retryBudgetForRun(db, input.run);
      // Nothing was sent to a session that could not be continued, so its loss is not one of the Agent's failures: one
      // fresh attempt beyond the default budget, at most once per interruption (giving the session up clears its record).
      const interruption = interruptedSessionLost(current.rows[0]?.model_override_json, failureCodes)
        ? runInterruption(current.rows[0]?.model_override_json) : null;
      const sessionLost = interruption !== null;
      const controllerLost = reasonCode === EXECUTION_CONTROLLER_LOST && currentStatus === "orphaned";
      const controllerRecoveryExhausted = controllerLost && controllerLosses > MAX_CONTROLLER_RECOVERIES;
      const budgetExceeded = maxCost !== null && totalCost !== null && totalCost >= maxCost;
      const recovery = reasonCode === SUBSCRIPTION_QUOTA_EXHAUSTED && !budgetExceeded && attemptNumber < maxAttempts && !managedFailFast
        ? await prepareQuotaRecovery(db, await repository.getRun(input.run.space_id, input.run.id) ?? input.run, attemptNumber + 1)
        : null;
      const retryable = isRetryableRunErrorCode(reasonCode);
      const canRetry = (retryable || Boolean(recovery) || sessionLost) && !budgetExceeded
        && !controllerRecoveryExhausted && (attemptNumber < maxAttempts || (sessionLost && !explicitCap));
      if (resumeRefused && !canRetry) return null;
      // Managed Source/Research executions still own their final failure and
      // user-facing retry action. Allow only the Supervisor's bounded,
      // automatic recovery for transient failures; once that is unavailable
      // or exhausted, leave the run terminal so the owning operation can
      // surface the real error instead of creating a second review gate.
      // Interactive chat already has a user-facing retry surface and must
      // close the turn with an explicit failure reply. Turning an exhausted
      // or non-retryable chat failure into `waiting_for_review` suppresses
      // that reply and exposes an unexplained internal hold in the thread.
      // Genuine policy/authorization pauses enter waiting_for_review before
      // terminal supervision and remain unaffected by this rule.
      if ((managedFailFast || interactiveChat) && !canRetry) return null;
      // A server replacement says nothing about the chosen runtime's health.
      const hasFallbackRoute = canRetry && !recovery && !controllerLost && !sessionLost
        ? await new PgRouteDecisionRepository(db).hasFallbackRoute(input.run)
        : false;
      const userId = input.run.owner_user_id ?? input.run.instructed_by_user_id ?? null;
      const decision: SupervisorDecision = budgetExceeded
        ? {
            decision: "budget_exceeded",
            reason_code: "run_budget_exceeded",
            attempt_number: attemptNumber,
            total_estimated_cost_usd: totalCost,
            max_cost_usd: maxCost,
          }
        : canRetry && userId
          ? {
              decision: hasFallbackRoute ? "retry_fallback_route" : "retry_same_route",
              reason_code: reasonCode,
              attempt_number: attemptNumber,
              total_estimated_cost_usd: totalCost,
              max_cost_usd: maxCost,
            }
          : {
              decision: "human_review",
              reason_code: !retryable
                ? reasonCode
                : !userId
                  ? "retry_identity_unavailable"
                  : controllerRecoveryExhausted
                    ? "controller_recovery_cap_reached"
                    : "retry_attempt_cap_reached",
              attempt_number: attemptNumber,
              total_estimated_cost_usd: totalCost,
              max_cost_usd: maxCost,
            };

      const decisionId = randomUUID();
      await db.query(
        `INSERT INTO run_supervisor_decisions (
           id, space_id, run_id, attempt_id, decision, reason_code,
           next_attempt_number, total_estimated_cost_usd, max_cost_usd,
           metadata_json, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)`,
        [
          decisionId,
          input.run.space_id,
          input.run.id,
          attempt.id,
          decision.decision,
          decision.reason_code,
          decision.decision === "retry_same_route" || decision.decision === "retry_fallback_route"
            ? attemptNumber + 1
            : null,
          decision.total_estimated_cost_usd,
          decision.max_cost_usd,
          JSON.stringify({
            max_attempts: maxAttempts,
            controller_loss_attempts: controllerLosses,
            max_controller_recoveries: MAX_CONTROLLER_RECOVERIES,
            reroute: decision.decision === "retry_fallback_route",
            retryable,
            quota_recovery: Boolean(recovery),
            source_status: input.run.status,
            outcome_status: input.evaluation.outcome_status,
          }),
          new Date().toISOString(),
        ],
      );

      if (decision.decision === "retry_same_route" || decision.decision === "retry_fallback_route") {
        const requeued = await repository.requeueRunForRetry({
          run_id: input.run.id,
          space_id: input.run.space_id,
          updated_at: new Date().toISOString(),
          // What the fresh session has to pick up is the interrupted work, not a failed reply.
          reason_code: interruption?.reason ?? decision.reason_code,
          attempt_number: attemptNumber + 1,
        });
        if (!requeued) throw new Error("Supervisor could not requeue the failed run");
        if (sessionLost) await dropInterruptedSession(db, { ...input.run, ...current.rows[0]! });
        const queue = new PgJobQueueRepository(db);
        await queue.supersedeAgentRunJobs(input.run.space_id, input.run.id);
        if (recovery) {
          await holdInterruptedRun(db, input.run.space_id, input.run.id, recovery);
        } else await queue.ensureAgentRunJob({
          job_type: "agent_run",
          space_id: input.run.space_id,
          user_id: userId,
          agent_id: input.run.agent_id,
          project_folder_id: input.run.project_folder_id,
          max_attempts: 3,
          payload: { run_id: input.run.id, supervisor_attempt: attemptNumber + 1 },
        });
      } else if (decision.decision !== "cancelled") {
        const reason = decision.decision === "budget_exceeded"
          ? "Run cost cap was reached before another physical attempt could start."
          : `Supervisor requires human review after attempt ${attemptNumber}: ${decision.reason_code}.`;
        const held = await repository.holdRunForSupervisorReview({
          run_id: input.run.id,
          space_id: input.run.space_id,
          updated_at: new Date().toISOString(),
          reason_code: decision.reason_code,
          message: reason,
        });
        // Same rule as the requeue branch: a decision whose transition did
        // not happen is not committed as if it had.
        if (!held) throw new Error("Supervisor could not hold the run for review");
      }
      const transactionSignalEmitter = this.signalEmitter?.forDatabase(db);
      if (transactionSignalEmitter) {
        await bestEffortStep(db, "supervisor_signal", () => transactionSignalEmitter.emitSupervisorOutcomeForRun({
          run: input.run,
          sourceId: decisionId,
          outcome: decision.decision,
          summary: `Supervisor selected '${decision.decision}' for run '${input.run.id}'.`,
          payload: {
            decision_id: decisionId,
            reason_code: decision.reason_code,
            attempt_number: decision.attempt_number,
            total_estimated_cost_usd: decision.total_estimated_cost_usd,
            max_cost_usd: decision.max_cost_usd,
          },
          severity: decision.decision === "human_review" || decision.decision === "budget_exceeded" ? "error" : "info",
        }), () => undefined);
      }
      return decision;
    });
  }
}

async function ensureAttempt(db: Queryable, run: RunRecord): Promise<AttemptRow> {
  const existing = await new PgRunRepository(db).getLatestRunAttempt(run.space_id, run.id);
  if (existing) return existing;
  const now = run.ended_at ?? run.updated_at ?? new Date().toISOString();
  const id = randomUUID();
  const failure = objectValue(run.error_json);
  const failureCode = typeof failure.error_code === "string" && failure.error_code ? failure.error_code : null;
  await db.query(
    `INSERT INTO run_attempts (
       id, space_id, run_id, attempt_number, status,
       started_at, ended_at, last_activity_at, error_code, error_json, created_at, updated_at
     ) VALUES ($1, $2, $3, 1, $4, $5, $6, $6, $7, $8::jsonb, $5, $6)
     ON CONFLICT (space_id, run_id, attempt_number) DO NOTHING`,
    [id, run.space_id, run.id, attemptStatusForRun(run.status), run.started_at ?? now, now, failureCode,
      JSON.stringify(run.error_json ?? {})],
  );
  const created = await new PgRunRepository(db).getLatestRunAttempt(run.space_id, run.id);
  if (!created) throw new Error(`Run attempt was not created for run '${run.id}'`);
  return created;
}

/**
 * Requeueing or holding the Run replaces its own error, so the refused attempt
 * keeps what the CLI said and when. Attempts written without a
 * `runtime_failure` take it from the Run while the Run still has it.
 */
async function keepRefusalOnAttempt(db: Queryable, run: RunRecord, attemptId: string): Promise<void> {
  await db.query(
    `UPDATE run_attempts attempt
        SET error_code = COALESCE(attempt.error_code, $4),
            ended_at = COALESCE(attempt.ended_at, run.ended_at, run.updated_at),
            error_json = COALESCE(NULLIF(attempt.error_json, 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('runtime_failure',
              COALESCE(NULLIF(run.error_json->'runtime_failure', 'null'::jsonb), jsonb_build_object('category', 'quota', 'message', run.error_message)))
       FROM runs run
      WHERE attempt.space_id = $1 AND attempt.id = $3 AND run.space_id = $1 AND run.id = $2
        AND NULLIF(attempt.error_json->'runtime_failure', 'null'::jsonb) IS NULL
        AND COALESCE(run.error_json->>'runtime_failure', run.error_message) IS NOT NULL`,
    [run.space_id, run.id, attemptId, SUBSCRIPTION_QUOTA_EXHAUSTED],
  );
}

function isSupervisableStatus(status: string): boolean {
  return status === "failed" || status === "degraded" || status === "orphaned";
}

function isInteractiveChatRun(run: RunRecord): boolean {
  if (!run.model_override_json || typeof run.model_override_json !== "object" || Array.isArray(run.model_override_json)) {
    return false;
  }
  const chatTurn = (run.model_override_json as Record<string, unknown>).chat_turn;
  return Boolean(
    chatTurn
    && typeof chatTurn === "object"
    && !Array.isArray(chatTurn)
    && (chatTurn as Record<string, unknown>).schema_version === "chat_turn.v1",
  );
}

function attemptStatusForRun(status: string): string {
  return status === "orphaned" ? "orphaned" : status === "degraded" ? "degraded" : "failed";
}

async function retryBudgetForRun(db: Queryable, run: RunRecord): Promise<{ maxAttempts: number; controllerLosses: number; explicitCap: boolean }> {
  const result = await db.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM run_attempts
      WHERE space_id = $1 AND run_id = $2 AND status = 'orphaned'
        AND error_json->>'error_code' = $3`,
    [run.space_id, run.id, EXECUTION_CONTROLLER_LOST],
  );
  const controllerLosses = Number(result.rows[0]?.count ?? 0);
  const configured = contractRecord(run.contract_snapshot_json).max_attempts;
  // Explicit contracts still cap all physical attempts. Only the implicit
  // default separates infrastructure interruptions from Agent failures, with
  // at most three extra recoveries (five physical attempts in total).
  const explicitCap = typeof configured === "number" && Number.isFinite(configured);
  const maxAttempts = explicitCap
    ? Math.max(1, Math.min(10, Math.floor(configured)))
    : DEFAULT_MAX_RUN_ATTEMPTS + Math.min(controllerLosses, MAX_CONTROLLER_RECOVERIES);
  return { maxAttempts, controllerLosses, explicitCap };
}

function maxCostForRun(run: RunRecord): number | null {
  const configured = contractRecord(run.contract_snapshot_json).max_cost;
  return typeof configured === "number" && Number.isFinite(configured) && configured >= 0
    ? configured
    : null;
}

function errorCodeFromRun(run: RunRecord): string | null {
  if (!run.error_json || typeof run.error_json !== "object" || Array.isArray(run.error_json)) return null;
  const value = (run.error_json as Record<string, unknown>).error_code;
  return typeof value === "string" && value ? value : null;
}

function numberOrNull(value: string | number | null | undefined): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return null;
}
