import {
  type PgRunRepository,
  type RunEvaluationRecord,
  type RunFinalizationRecord,
  type RunRecord,
} from "./repository.js";
import type { EvolutionRunEvaluationForSolidifier } from "../evolution/solidifier.js";
import { EvolutionSignalEmitter } from "../evolution/signalEmitters.js";
import {
  hasDeclaredVerificationChecks,
  summarizeVerificationResults,
} from "./verification/index.js";
import type { VerificationResultRecord } from "./verification/index.js";
import type { RunSupervisorPort } from "./supervisor.js";
import { EXECUTION_CONTROLLER_LOST, TASK_DRY_RUN_UNSUPPORTED } from "./retryPolicy.js";
import { RUN_EXECUTION_ERROR_CODES } from "@rainver/protocol";

const RUN_FINALIZER_VERSION = "post_run_finalization.v1";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "degraded", "cancelled", "orphaned"]);

const EXACT_ERROR_CODE_MAP: Record<string, { layer: string; reason: string }> = {
  sandbox_required: { layer: "sandbox", reason: "sandbox_required" },
  docker_sandbox_not_supported: {
    layer: "sandbox",
    reason: "docker_sandbox_not_supported",
  },
  docker_network_policy_denied: {
    layer: "sandbox",
    reason: "docker_network_policy_denied",
  },
  sandbox_runner_unavailable: {
    layer: "sandbox",
    reason: "sandbox_runner_unavailable",
  },
  sandbox_namespace_unavailable: {
    layer: "sandbox",
    reason: "sandbox_namespace_unavailable",
  },
  file_access_adapter_requires_worktree_policy: {
    layer: "policy",
    reason: "file_access_adapter_requires_worktree_policy",
  },
  credentials_missing: { layer: "policy", reason: "credentials_missing" },
  // A bounded ProviderTask's send or attempt its authorization refused, or a redirect a guarded
  // send would have followed (`ProviderSendRefusedError`): nothing more was sent.
  provider_send_refused: { layer: "policy", reason: "provider_send_refused" },
  provider_redirect_refused: { layer: "policy", reason: "provider_redirect_refused" },
  // A send whose fence could not decide (a database or other error): nothing was sent; not a refusal.
  provider_send_admission_failed: { layer: "orchestration", reason: "provider_send_admission_failed" },
  adapter_runtime_error: { layer: "runtime", reason: "adapter_runtime_error" },
  runtime_auth_required: { layer: "runtime", reason: "runtime_auth_required" },
  subscription_quota_exhausted: { layer: "runtime", reason: "subscription_quota_exhausted" },
  runtime_input_too_large: { layer: "runtime", reason: "runtime_input_too_large" },
  semantic_rejection: { layer: "task_spec", reason: "semantic_rejection" },
  runtime_removed: { layer: "runtime", reason: "runtime_removed" },
  orphaned: { layer: "orchestration", reason: "orphaned" },
  [EXECUTION_CONTROLLER_LOST]: { layer: "orchestration", reason: EXECUTION_CONTROLLER_LOST },
  duplicate_execution: { layer: "orchestration", reason: "duplicate_execution" },
  run_cancelled: { layer: "orchestration", reason: "run_cancelled" },
  validation_failed: { layer: "validation", reason: "validation_failed" },
  verification_failed: { layer: "validation", reason: "verification_failed" },
  usage_recording_failed: {
    layer: "orchestration",
    reason: "usage_recording_failed",
  },
  run_exchange_output_validation_failed: {
    layer: "validation",
    reason: "run_exchange_output_validation_failed",
  },
  validation_command_failed: {
    layer: "validation",
    reason: "validation_command_failed",
  },
  code_patch_validation_failed: {
    layer: "validation",
    reason: "code_patch_validation_failed",
  },
  code_patch_collection_error: {
    layer: "tool",
    reason: "code_patch_collection_error",
  },
  produced_artifact_ingestion_error: {
    layer: "tool",
    reason: "produced_artifact_ingestion_error",
  },
  runtime_output_artifact: { layer: "tool", reason: "runtime_output_artifact" },
  output_artifact_materialization_error: {
    layer: "tool",
    reason: "output_artifact_materialization_error",
  },
  output_proposal_materialization_error: {
    layer: "tool",
    reason: "output_proposal_materialization_error",
  },
  output_activity_materialization_error: {
    layer: "tool",
    reason: "output_activity_materialization_error",
  },
};

/**
 * The failure reason codes this service writes from its own vocabulary: the exact map, the
 * verification outcomes and the Run execution codes the protocol enumerates. Anything else in
 * `failure_reason_code` is a diagnostic an adapter or runtime reported (`error_code` is any
 * non-empty string) and is not a stable code.
 */
export const STABLE_RUN_FAILURE_REASON_CODES: ReadonlySet<string> = new Set([
  ...Object.values(EXACT_ERROR_CODE_MAP).map((entry) => entry.reason),
  "verification_missing", "verification_failed", "verification_incomplete",
  ...RUN_EXECUTION_ERROR_CODES,
]);

class RunNotFoundError extends Error {}
export class NonTerminalRunError extends Error {}

interface EvolutionRunEvaluationSolidifier {
  solidifyFromRunEvaluation(
    evaluation: EvolutionRunEvaluationForSolidifier,
  ): Promise<{ id: string } | null>;
}

interface RunEstimatedCostReader {
  getRunEstimatedCost(spaceId: string, runId: string): Promise<number | null>;
}

/**
 * What settling a terminal Run means: the reconcilers that carry its outcome
 * into durable domain state — the Plan or Workflow graph it is a node of, the
 * Task it worked on, the autonomy candidate, the follow-up Tasks it asked
 * for. Each is keyed so a resumed settlement skips the ones already done.
 */
export interface RunSettlementPort {
  reconcilers(run: RunRecord): ReadonlyArray<{
    key: string;
    settle(run: RunRecord): Promise<void>;
    /**
     * For a step whose completion is visible in state: true when the
     * obligation is still unmet although the ledger records it done. Such a
     * step runs again; the ledger keys otherwise only accumulate.
     */
    owed?(run: RunRecord): Promise<boolean>;
  }>;
}

/**
 * Settlement still owed after this pass: the finalization is durable, the
 * completion gate is not committed, and the worker sweep resumes it. Carries
 * only the reconciler key and a code, never internals.
 */
export class RunSettlementPendingError extends Error {
  readonly code = "settlement_pending";
  constructor(readonly reconcilerKey: string) {
    super(`Run settlement is pending: ${reconcilerKey} did not complete and will be retried`);
    this.name = "RunSettlementPendingError";
  }
}

export class PostRunFinalizationService {
  constructor(
    private readonly repository: PgRunRepository,
    private readonly evolutionSolidifier?: EvolutionRunEvaluationSolidifier,
    private readonly evolutionSignalEmitter?: EvolutionSignalEmitter,
    private readonly runEstimatedCostReader?: RunEstimatedCostReader,
    private readonly settlement?: RunSettlementPort,
    private readonly supervisor?: RunSupervisorPort,
  ) {}

  async finalize(runId: string, spaceId: string): Promise<RunFinalizationRecord> {
    const run = await this.repository.getRun(spaceId, runId);
    if (!run) {
      throw new RunNotFoundError(`Run '${runId}' not found in space '${spaceId}'`);
    }
    // A Supervisor hold may still owe settlement from its terminal attempt.
    // Only an existing finalization may resume below; a policy pause must
    // never create evaluation evidence or settle unfinished execution.
    if (!TERMINAL_STATUSES.has(run.status) && run.status !== "waiting_for_review") {
      throw new NonTerminalRunError(
        `Run '${runId}' is not terminal (status='${run.status}'); finalization requires a terminal status: succeeded, failed, degraded, or cancelled.`,
      );
    }

    const attemptNumber = await this.currentAttemptNumber(run);
    return this.repository.withRunFinalizationLock(
      spaceId,
      runId,
      attemptNumber,
      RUN_FINALIZER_VERSION,
      (repository) => new PostRunFinalizationService(
        repository,
        this.evolutionSolidifier,
        this.evolutionSignalEmitter,
        this.runEstimatedCostReader,
        this.settlement,
        this.supervisor,
      ).finalizeLocked(run, attemptNumber),
    );
  }

  private async finalizeLocked(
    snapshot: RunRecord,
    attemptNumber: number,
  ): Promise<RunFinalizationRecord> {
    const spaceId = snapshot.space_id;
    const runId = snapshot.id;
    const existing = await this.repository.getRunFinalizationByVersion(
      spaceId,
      runId,
      attemptNumber,
      RUN_FINALIZER_VERSION,
    );
    // The Run and attempt were read separately before this lock. A competing
    // finalizer can have queued (or even finished) a successor between them.
    // Only the current terminal snapshot may supply evidence for this attempt.
    const run = await this.repository.getRun(spaceId, runId);
    if (!run) throw new RunNotFoundError(`Run '${runId}' not found in space '${spaceId}'`);
    if (await this.currentAttemptNumber(run) !== attemptNumber) {
      if (existing) return existing;
      throw new NonTerminalRunError(`Run '${runId}' changed physical attempt before finalization; retry with its current status.`);
    }
    if (existing) {
      // A previous pass may have persisted its evaluation before supervision
      // or settlement finished. Resume that work only for this same attempt.
      const verificationResults = await this.repository.listVerificationResults(spaceId, runId);
      const repeatedEvaluation = {
        id: existing.run_evaluation_id,
        outcome_status: existing.outcome_status ?? "unknown",
        failure_layer: existing.failure_layer,
        failure_reason_code: isSupervisableStatus(run.status)
          ? stringValue(recordValue(run.error_json).error_code) ?? existing.failure_reason_code
          : existing.failure_reason_code,
        trajectory_status: existing.trajectory_status,
      };
      await this.emitSignalsBestEffort({
        run,
        estimated_cost_usd: await this.estimatedCostBestEffort(spaceId, runId),
        evaluation: repeatedEvaluation,
        verification: summarizeVerificationResults(verificationResults),
        repeated: true,
      });
      if (isSupervisableStatus(run.status)) {
        await this.superviseBestEffort(run, repeatedEvaluation, attemptNumber);
      }
      if (!existing.settled_at || await this.settlementOwed(run, existing)) {
        const currentRun = await this.repository.getRun(spaceId, runId);
        await this.settle(currentRun ?? run, existing);
      }
      return existing;
    }

    if (!TERMINAL_STATUSES.has(run.status)) {
      throw new NonTerminalRunError(`Run '${runId}' is no longer terminal (status='${run.status}'); finalization requires a terminal status.`);
    }

    // Idempotency rests on the finalization row, written last. A pass that
    // evaluated and then failed before writing it left its evaluation behind;
    // the retry classifies the same attempt, so it takes that one rather than
    // appending a second evaluation and a second task bridge row.
    const evaluation = await this.repository.getRunEvaluationForAttempt(spaceId, runId, attemptNumber)
      ?? await this.evaluate(run, attemptNumber);
    const now = new Date().toISOString();
    const taskBridge = recordValue(run.error_json).error_code === TASK_DRY_RUN_UNSUPPORTED
      ? { taskEvaluationId: null, skippedReason: TASK_DRY_RUN_UNSUPPORTED }
      : await this.repository.bridgeTaskEvaluationForRunEvaluation(spaceId, evaluation);
    const evolutionExperience = await this.evolutionSolidifier?.solidifyFromRunEvaluation(evaluation) ?? null;
    const skippedReasons = taskBridge.skippedReason ? [taskBridge.skippedReason] : [];
    const finalization = await this.repository.insertRunFinalization({
      space_id: spaceId,
      run_id: runId,
      attempt_number: attemptNumber,
      finalizer_version: RUN_FINALIZER_VERSION,
      status: "completed",
      run_evaluation_id: evaluation.id,
      task_evaluation_id: taskBridge.taskEvaluationId,
      outcome_status: evaluation.outcome_status,
      failure_layer: evaluation.failure_layer,
      failure_reason_code: evaluation.failure_reason_code,
      trajectory_status: evaluation.trajectory_status,
      skipped_reasons_json: skippedReasons,
      metadata_json: {
        finalizer_version: RUN_FINALIZER_VERSION,
        attempt_number: attemptNumber,
        evolution_experience_id: evolutionExperience?.id ?? null,
      },
      finalized_at: now,
      created_at: now,
    });
    const verificationResults = await this.repository.listVerificationResults(spaceId, runId);
    await this.emitSignalsBestEffort({
      run,
      estimated_cost_usd: await this.estimatedCostBestEffort(spaceId, runId),
      evaluation,
      verification: summarizeVerificationResults(verificationResults),
    });
    try {
      await this.repository.appendRunEvent({
        run_id: runId,
        space_id: spaceId,
        event_type: "run_finalized",
        status: "succeeded",
        metadata_json: {
          run_finalization_id: finalization.id,
          run_evaluation_id: evaluation.id,
          task_evaluation_id: taskBridge.taskEvaluationId,
          evolution_experience_id: evolutionExperience?.id ?? null,
          skipped_reasons: skippedReasons,
          finalizer_version: RUN_FINALIZER_VERSION,
        },
      });
    } catch {
      // RunEvent is an append-only audit log. A missed audit event must not
      // turn a completed finalization into a failed one.
    }
    await this.superviseBestEffort(run, evaluation, attemptNumber);
    const currentRun = await this.repository.getRun(spaceId, runId);
    await this.settle(currentRun ?? run, finalization);
    return finalization;
  }

  private async superviseBestEffort(
    run: RunRecord,
    evaluation: Pick<RunEvaluationRecord, "failure_reason_code" | "outcome_status">,
    attemptNumber: number,
  ): Promise<void> {
    if (!this.supervisor) return;
    // The evaluation is durable and repeated finalization is idempotent, but a
    // missing Supervisor decision is not optional: callers must retry until
    // the retry/review transition is committed.
    await this.supervisor.supervise({ run, evaluation, attempt_number: attemptNumber });
  }

  /**
   * The completion gate. Every settlement reconciler must complete before it
   * commits; one that fails leaves the finalization unsettled — with the ones
   * that did complete recorded, so a resumed pass does not redo them — and the
   * worker sweep tries again. Signals, the audit event and cost estimates are
   * best-effort extras outside the gate.
   */
  private async settle(run: RunRecord, finalization: RunFinalizationRecord): Promise<void> {
    // Supervision can commit a successor while this finalizer still owns the
    // previous attempt's lock. That successor may already have finished on
    // another worker; only its own finalization may reconcile its outcome.
    // The earlier finalization can close its own completion gate: it owes
    // no domain reconciliation once superseded, and must not look pending.
    const reconcilers = await this.currentAttemptNumber(run) === finalization.attempt_number
      ? this.settlement?.reconcilers(run) ?? [] : [];
    const recorded = recordValue(finalization.settlement_json).completed;
    const completed = new Set(Array.isArray(recorded) ? recorded.filter((key): key is string => typeof key === "string") : []);
    let failure: { key: string; error_code: string; message: string } | null = null;
    for (const { key, settle, owed } of reconcilers) {
      if (completed.has(key)) {
        if (!await owed?.(run)) continue;
        completed.delete(key);
      }
      try {
        await settle(run);
        completed.add(key);
      } catch (error) {
        // The next reconciler still runs: they settle unrelated things, and
        // one failing must not hold the others back.
        failure ??= {
          key,
          error_code: stringValue(recordValue(error).code) ?? "reconciler_failed",
          message: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        };
        process.stderr.write(`[runs] settlement reconciler ${key} failed for run ${run.id}: ${failure.key === key ? failure.message : String(error)}\n`);
      }
    }
    await this.repository.recordRunSettlement(run.space_id, finalization.id, {
      completed: [...completed],
      failure,
      at: new Date().toISOString(),
    });
    if (failure) throw new RunSettlementPendingError(failure.key);
  }

  /** A settled record still owes a step it lacks, or one whose obligation state shows unmet. */
  private async settlementOwed(run: RunRecord, finalization: RunFinalizationRecord): Promise<boolean> {
    const recorded = recordValue(finalization.settlement_json).completed;
    const completed = new Set(Array.isArray(recorded) ? recorded : []);
    for (const step of this.settlement?.reconcilers(run) ?? []) {
      if (!completed.has(step.key) || await step.owed?.(run)) return true;
    }
    return false;
  }

  private async estimatedCostBestEffort(spaceId: string, runId: string): Promise<number | null> {
    if (!this.runEstimatedCostReader) return null;
    try {
      return await this.runEstimatedCostReader.getRunEstimatedCost(spaceId, runId);
    } catch {
      return null;
    }
  }

  private async currentAttemptNumber(run: RunRecord): Promise<number> {
    const getLatestRunAttempt = this.repository.getLatestRunAttempt;
    if (typeof getLatestRunAttempt !== "function") return 1;
    const attempt = await getLatestRunAttempt.call(this.repository, run.space_id, run.id);
    return attempt?.attempt_number && attempt.attempt_number > 0 ? attempt.attempt_number : 1;
  }

  private async emitSignalsBestEffort(input: Parameters<EvolutionSignalEmitter["emitRunFinalization"]>[0]): Promise<void> {
    if (!this.evolutionSignalEmitter) return;
    try {
      await this.evolutionSignalEmitter.emitRunFinalization(input);
    } catch {
      // Evolution telemetry is advisory. A signal write must not change the
      // run's finalization result or make a retry appear to have failed.
    }
  }

  private async evaluate(run: RunRecord, attemptNumber: number): Promise<RunEvaluationRecord> {
    const [allSteps, allEvents] = await Promise.all([
      this.repository.listRunSteps(run.space_id, run.id),
      this.repository.listRunEvents(run.space_id, run.id),
    ]);
    // Steps/events are stamped with the attempt that produced them. Evaluation
    // classifies one attempt, so a prior attempt's failure evidence must not
    // leak into a retry's classification. Unstamped rows (written while no
    // attempt row existed) stay included.
    const steps = allSteps.filter(
      (step) => step.attempt_number === null || step.attempt_number === attemptNumber,
    );
    const events = allEvents.filter(
      (event) => event.attempt_number === null || event.attempt_number === attemptNumber,
    );
    const eventErrorCodes = events
      .map((event) => event.error_code)
      .filter((code): code is string => Boolean(code));
    const stepErrorCodes = steps
      .filter((step) => step.status === "failed" && step.error_type)
      .map((step) => step.error_type as string);
    const errorCodes = dedupe([
      ...eventErrorCodes,
      ...collectErrorCodes(run.error_json),
      ...collectErrorCodes(run.output_json),
      ...stepErrorCodes,
    ]);
    const verificationResults = await this.repository.listVerificationResults(run.space_id, run.id);
    const verification = summarizeVerificationResults(verificationResults);
    const verificationFailure = verificationFailureForRun(run, verificationResults);
    const mapped = mapFailure(errorCodes, verificationFailure);
    const outcome = outcomeForRun(run, mapped.reason, verification);
    const now = new Date().toISOString();
    return this.repository.insertRunEvaluation({
      space_id: run.space_id,
      run_id: run.id,
      outcome_status: outcome.outcome_status,
      failure_layer: mapped.layer,
      failure_reason_code: mapped.reason,
      trajectory_status: outcome.trajectory_status,
      evidence_json: {
        run_status: run.status,
        attempt_number: attemptNumber,
        event_count: events.length,
        step_count: steps.length,
        event_types: events.map((event) => event.event_type),
        error_codes: errorCodes,
        required_sandbox_level: run.required_sandbox_level,
        runtime_key: run.runtime_key,
        verification,
        verification_results: verificationResults.map((result) => ({
          verifier_type: result.verifier_type,
          verifier_version: result.verifier_version,
          status: result.status,
          summary: result.summary,
        })),
      },
      rule_trace_json: [
        {
          rule: "ts_post_run_finalization.v1",
          terminal_status: run.status,
          attempt_number: attemptNumber,
          mapped_failure_reason: mapped.reason,
          verification_status: verification.status,
        },
      ],
      notes: null,
      evaluated_at: now,
    });
  }
}

function outcomeForRun(
  run: RunRecord,
  failureReason: string | null,
  verification: ReturnType<typeof summarizeVerificationResults>,
): { outcome_status: string; trajectory_status: string } {
  if (run.status === "succeeded") {
    if (failureReason === "verification_missing" || failureReason === "verification_incomplete") {
      return { outcome_status: "unknown", trajectory_status: "insufficient_evidence" };
    }
    if (verification.status === "failed") {
      return { outcome_status: "failed", trajectory_status: "incomplete" };
    }
    if (verification.status === "incomplete") {
      return { outcome_status: "unknown", trajectory_status: "insufficient_evidence" };
    }
    return failureReason
      ? { outcome_status: "partial", trajectory_status: "incomplete" }
      : { outcome_status: "passed", trajectory_status: "acceptable" };
  }
  if (run.status === "degraded") {
    return { outcome_status: "partial", trajectory_status: "incomplete" };
  }
  if (run.status === "cancelled") {
    return { outcome_status: "failed", trajectory_status: "incomplete" };
  }
  return { outcome_status: "failed", trajectory_status: "incomplete" };
}

function mapFailure(
  errorCodes: string[],
  verificationFailure: string | null,
): { layer: string | null; reason: string | null } {
  for (const code of errorCodes) {
    const mapped = EXACT_ERROR_CODE_MAP[code];
    if (mapped) return { layer: mapped.layer, reason: mapped.reason };
  }
  if (verificationFailure) return { layer: "validation", reason: verificationFailure };
  if (errorCodes.length > 0) return { layer: "unknown", reason: errorCodes[0] };
  return { layer: null, reason: null };
}

function verificationFailureForRun(
  run: RunRecord,
  results: VerificationResultRecord[],
): string | null {
  const declared = hasDeclaredVerificationChecks(run);
  if (!declared) return null;
  if (results.length === 0) return "verification_missing";
  if (results.some((result) => result.status === "failed" || result.status === "error")) {
    return "verification_failed";
  }
  if (results.some((result) => result.status === "skipped")) return "verification_incomplete";
  return null;
}

function collectErrorCodes(value: unknown): string[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  const codes = [record.error_code, record.code].filter(
    (code): code is string => typeof code === "string" && code.length > 0,
  );
  return codes;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values)];
}

function isSupervisableStatus(status: string): boolean {
  return status === "failed" || status === "degraded" || status === "orphaned";
}

function recordValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
