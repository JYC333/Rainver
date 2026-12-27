import type { ServerConfig } from "../../config.js";
import type { Queryable } from "../routeUtils/common.js";
import type { CredentialSpendBasis } from "../policy/credentialSpend.js";
import { resolveProviderCommandStore } from "../providers/commands/store.js";
import { completeProviderMessages, isSendFenceVerdict, ProviderSendRefusedError } from "../providers/invocation/invocation.js";
import { type ProviderStructuredOutput } from "../providers/invocation/structuredOutput.js";
import { ProviderInvocationError } from "../providers/invocation/invocationError.js";
import { PgRunRepository } from "./repository.js";
import type { RunContractSnapshotInput } from "./contractSnapshot.js";
import { canonicalRunOutput } from "./orchestrationResults.js";
import type { RetrievalEgressPolicy } from "../retrieval/egress/egressPolicy.js";
import { JobEffectLeaseLost, hasJobEffectAuthority, jobEffectAuthorityLost, lockCurrentJobClaim } from "../jobs/effectAuthority.js";
import type { JobEnvelopeForHandler } from "../jobs/handlerRegistry.js";
import { withRunTerminalOwner } from "../systemActions/operations/proposalTransitions.js";

/**
 * One bounded ProviderTask, one Run.
 *
 * ADR 0022 §2/§3: bounded work that needs Run lifecycle,
 * retry, artifacts or verification records a `provider_task` Run — no Agent,
 * no AgentVersion, no manufactured Runtime Profile — while incidental calls
 * (title generation, query rewriting, reranking) use the ProviderTask ledger
 * alone and create no Run.
 *
 * The lifecycle rule this owns is the one
 * [`RUNS_AND_OUTPUTS.md`](../../../../.agent/architecture/RUNS_AND_OUTPUTS.md)
 * states: *one bounded task is one Run however many provider attempts its key
 * pool makes*. Every attempt links itself to the same Run, and the Run's
 * terminal state is decided once, when the task itself succeeds or fails.
 * Do not create a new Run per attempt. This is the only implementation.
 */

export class BoundedProviderTaskError extends Error {
  /**
   * `statusCode` marks a refusal an authorization gate or send fence states as its verdict
   * (`isSendFenceVerdict`): the Run is no longer the worker's to start or send.
   */
  constructor(readonly code: string, message: string, readonly statusCode?: number) {
    super(message);
    this.name = "BoundedProviderTaskError";
  }
}

/**
 * Stable outcomes of a bounded task a worker's Job retry cannot change (`providerTaskRunHandler`):
 * an authorization refusal or refused redirect is permanent — its Run fails now; another authority
 * (a cancel, the Job's new owner) owns the Run that left `queued`/`running`.
 */
export const BOUNDED_TASK_PERMANENT_REFUSALS: ReadonlySet<string> = new Set(["provider_send_refused", "provider_redirect_refused"]);
export const BOUNDED_TASK_OWNERSHIP_EXITS: ReadonlySet<string> = new Set(["run_not_queued", "run_not_sendable"]);

interface BoundedProviderTaskCompletion {
  /** The provider's raw reply text. Empty for most structured contracts. */
  text: string;
  /** The validated structured output; always present for `structured`. */
  output: Record<string, unknown> | null;
  /** The ModelProvider row that answered, after every fallback. */
  providerId: string;
  model: string;
}

/**
 * Turns the accepted completion into the Run's durable result.
 *
 * Runs exactly once, before the Run is marked terminal, so a crash can only
 * ever leave work *un*published — never a succeeded Run whose output was never
 * applied. Return an envelope to have this module write the terminal row, or
 * `null` when the callback already wrote it because its durable writes and the
 * Run's terminal status have to commit together. Throwing a
 * `BoundedProviderTaskError` fails the Run once with that code.
 */
type BoundedProviderTaskFinalize = (
  completion: BoundedProviderTaskCompletion,
  runId: string,
) => Promise<{ outputText: string; outputJson: Record<string, unknown> } | null>;

interface BoundedProviderTaskBase {
  spaceId: string;
  userId: string;
  /** ProviderTask task name; also the usage-ledger task label. */
  task: string;
  /** The bounded task's capability identity, recorded on the Run. */
  capabilityId?: string | null;
  projectId?: string | null;
  providerId: string;
  model: string | null;
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: string }>;
  /** Short human-readable task statement stored on the Run. */
  prompt: string;
  /** The full rendered instruction stored on the Run for the logical I/O view. */
  instruction?: string | null;
  runType: string;
  triggerOrigin: string;
  /** Only used when this task creates its own Run; a queued Run froze it. */
  contractSnapshot?: RunContractSnapshotInput;
  spend: CredentialSpendBasis;
  /** Extra usage-ledger dimensions; the task/subject/project are set here. */
  metering?: Record<string, unknown>;
  /**
   * An already-queued `provider_task` Run this task belongs to. Present when a
   * worker performs the task: the Run was admitted and made durable at request
   * time, and the first attempt binds it to its ledger records rather than
   * creating a second Run. Absent for a task performed on the request path.
   */
  runId?: string | null;
  /** Domain gate executed inside the canonical attempt/Delivery transaction. */
  authorizeAttempt?: (db: Queryable, refs: import('../providers/commands/types.js').ProviderTaskAttemptRefs) => Promise<void>;
  allowProviderFallback?: boolean;
  /**
   * The provider egress policy for content this task carries (the Space switch, each
   * Source's consent, and a physical-send fence); the invocation refuses a denied
   * destination before any request and runs `authorizeSend` right before each send.
   */
  egressPolicy?: RetrievalEgressPolicy | null;
  /** A durable owner decides recovery after this one physical send. */
  singleAttempt?: true;
  deadlineSeconds?: number;
  /**
   * Whether a failed task marks the Run failed. A job-driven task hands this
   * to the handler instead, which fails the Run only once the job has no
   * retries left — the same rule `agent_run` applies.
   */
  failRunOnError?: boolean;
  /**
   * The Job a worker performs this task under. Its failure terminal is then written
   * only under that Job's current claim, whether or not the task's sends are
   * claim-bound: a worker whose Job was reclaimed or cancelled settles nothing.
   */
  failureClaim?: JobEnvelopeForHandler;
  finalize?: BoundedProviderTaskFinalize;
}

export type BoundedProviderTaskInput = BoundedProviderTaskBase & (
  | { completion: "structured"; outputFormat: ProviderStructuredOutput }
  | { completion: "text" }
);

type BoundedProviderTaskResult =
  | { ok: true; runId: string; output: Record<string, unknown>; text: string }
  | { ok: false; runId: string | null; errorCode: string; error: string };

/**
 * Runs one bounded completion and settles its ProviderTask Run.
 *
 * Never throws for a provider or contract failure: the caller decides how a
 * failed bounded task is surfaced, and the Run is already settled either way.
 */
export async function runBoundedProviderTask(
  db: Queryable,
  config: ServerConfig,
  input: BoundedProviderTaskInput,
): Promise<BoundedProviderTaskResult> {
  const failRun = input.failRunOnError !== false;
  let runId: string | null = input.runId ?? null;
  try {
    const completion = await completeProviderMessages(resolveProviderCommandStore(config), input.spaceId, {
      provider_id: input.providerId,
      signal:input.deadlineSeconds?AbortSignal.timeout(Math.max(1,Math.min(180,input.deadlineSeconds))*1000):undefined,
      model: input.model,
      system: input.system,
      messages: input.messages,
      task: input.task,
      allow_provider_fallback: input.allowProviderFallback,
      egressPolicy: input.egressPolicy,
      single_attempt: input.singleAttempt,
      ...(input.completion === "structured" ? { output_format: input.outputFormat } : {}),
      metering: {
        ...(input.metering ?? {}),
        subject_user_id: input.userId,
        source_type: "local_run",
        execution_channel: "managed_api",
        project_id: input.projectId ?? null,
        task: input.task,
      },
      spend: input.spend,
      providerTaskRunLifecycle: {
        // Every attempt links itself to the same Run. The first one either
        // binds the Run the caller already queued or creates one; the rest
        // find `runId` set and only report it back.
        onAttemptStarted: async (attemptDb, refs) => {
          try {
            await input.authorizeAttempt?.(attemptDb, refs);
          } catch (refusal) {
            // Only the domain's attempt gate refusing (`isSendFenceVerdict`: a 4xx refusal) is the same
            // stable code as a refused send. A lost Job claim keeps its own meaning (the Job's owner
            // settles), and a database or other error decided nothing: both pass through unchanged, so a
            // legitimate failure is never recorded as an authorization refusal.
            if (refusal instanceof JobEffectLeaseLost || refusal instanceof BoundedProviderTaskError || !isSendFenceVerdict(refusal)) throw refusal;
            throw new BoundedProviderTaskError(
              "provider_send_refused",
              refusal instanceof Error ? refusal.message : String(refusal),
            );
          }
          const attemptRuns = new PgRunRepository(attemptDb);
          if (input.runId) {
            const started = await attemptRuns.startQueuedProviderTaskRun({
              run_id: input.runId,
              space_id: input.spaceId,
              provider_id: refs.provider_id,
              control_id: refs.control_id,
              delivery_id: refs.delivery_id,
              invocation_snapshot_id: refs.invocation_snapshot_id,
            });
            if (!started) {
              // `WHERE status = 'queued'` refused the start. Already `running`
              // is the ordinary case — a job retry, or the next key in the
              // pool taking over the same task. Anything else means the Run
              // left `queued` under another authority (a cancel). Do not spend
              // the provider then. The durable writes land and the queued arm
              // of the terminal update fails 23514, and the person sees the
              // constraint name. The throw rolls this attempt's transaction
              // back before the call.
              const current = await attemptRuns.getRun(input.spaceId, input.runId);
              if (current?.status !== "running") {
                throw new BoundedProviderTaskError(
                  "run_not_queued",
                  `The bounded ${input.task} Run is '${current?.status ?? "missing"}', not queued; refusing to start it.`,
                  409,
                );
              }
            }
            return input.runId;
          }
          if (runId) return runId;
          const run = await attemptRuns.createProviderTaskRun({
            execution_kind: "provider_task",
            space_id: input.spaceId,
            user_id: input.userId,
            trigger_origin: input.triggerOrigin,
            run_type: input.runType,
            task: input.task,
            prompt: input.prompt,
            instruction: input.instruction ?? null,
            project_id: input.projectId ?? null,
            capability_id: input.capabilityId ?? null,
            provider_id: refs.provider_id,
            model: refs.model,
            control_id: refs.control_id,
            delivery_id: refs.delivery_id,
            invocation_snapshot_id: refs.invocation_snapshot_id,
            contract_snapshot: input.contractSnapshot,
          });
          // Deliberately not published here: this runs inside the attempt's
          // transaction, and the ledger link UPDATEs that follow it can still
          // roll the whole attempt back. Do not publish the id here. The
          // closure would hold a Run that does not exist, the failure would
          // settle nowhere, and the caller would be handed a `run_id` pointing
          // at no row. `onAttemptCompleted` runs after that transaction has
          // committed, and carries the same id.
          return run.id;
        },
        // A failed attempt is not a failed task while the pool still has
        // candidates left, so the Run's terminal state is decided below.
        onAttemptCompleted: async (refs) => {
          if (refs.run_id) runId = refs.run_id;
        },
      },
    });
    if (!runId) {
      return {
        ok: false,
        runId: null,
        errorCode: "provider_task_run_missing",
        error: `The bounded ${input.task} task completed without a ProviderTask Run.`,
      };
    }
    const output = completion.structured_output ?? null;
    if (input.completion === "structured" && !output) {
      return settleFailure(db, input, runId, failRun, {
        code: "structured_output_missing",
        message: `The bounded ${input.task} task returned no structured output.`,
      });
    }
    const applied = await input.finalize?.({
      text: completion.text,
      output,
      providerId: completion.provider_id,
      model: completion.model,
    }, runId);
    if (applied !== null) {
      const succeeded = {
        run_id: runId,
        space_id: input.spaceId,
        status: "succeeded" as const,
        output_json: canonicalRunOutput({
          success: true,
          outputText: applied?.outputText ?? "",
          outputJson: applied?.outputJson ?? output ?? {},
        }),
        completed_at: new Date().toISOString(),
      };
      // A claim-bound task publishes only under the Job's current claim.
      if (hasJobEffectAuthority()) await underCurrentClaim(db, input.spaceId, runId, undefined, tx => new PgRunRepository(tx).markRunTerminal(succeeded));
      else await new PgRunRepository(db).markRunTerminal(succeeded);
    }
    return { ok: true, runId, output: output ?? {}, text: completion.text };
  } catch (error) {
    // A refused send carries its fence's own refusal (a lost claim, a Run no longer sendable).
    const refusal = error instanceof ProviderSendRefusedError ? error.refusal : undefined;
    // The call's own egress check refusing the destination before any send is the same stable
    // verdict as its send fence's: `provider_send_refused`, never retried.
    const code = refusal instanceof BoundedProviderTaskError
      ? refusal.code
      : error instanceof BoundedProviderTaskError || error instanceof ProviderSendRefusedError
        ? error.code!
        : error instanceof ProviderInvocationError && error.code === "retrieval_egress_denied"
          ? "provider_send_refused"
          : "bounded_provider_task_failed";
    const message = error instanceof Error ? error.message : String(error);
    if (!runId) return { ok: false, runId: null, errorCode: code, error: message };
    // The Run left `queued` (or, at a send, `running`) under another authority,
    // which owns its terminal state: settling it here would overwrite a
    // cancellation with a failure of a task that was never performed.
    if (code === "run_not_queued" || code === "run_not_sendable") return { ok: false, runId, errorCode: code, error: message };
    // The Job's claim moved to another owner (a reclaim or cancel), which
    // settles the Run; a worker without the claim writes nothing.
    if (error instanceof JobEffectLeaseLost || refusal instanceof JobEffectLeaseLost || jobEffectAuthorityLost()) {
      return { ok: false, runId, errorCode: "job_claim_lost", error: message };
    }
    try {
      return await settleFailure(db, input, runId, failRun, { code, message });
    } catch (settlement) {
      // The claim moved while this failure was being settled: its new owner settles.
      if (settlement instanceof JobEffectLeaseLost) return { ok: false, runId, errorCode: "job_claim_lost", error: message };
      throw settlement;
    }
  }
}

async function settleFailure(
  db: Queryable,
  input: BoundedProviderTaskInput,
  runId: string,
  failRun: boolean,
  error: { code: string; message: string },
): Promise<BoundedProviderTaskResult> {
  if (failRun) {
    // A worker's task (the handler names its Job, or bound the Job's effect
    // authority for a claim-bound task) fails its Run only under that Job's
    // current claim, as a claim-bound task's sends and publication do.
    if (input.failureClaim || hasJobEffectAuthority()) await failBoundedProviderTaskRunUnderClaim(db, input.spaceId, runId, error, input.failureClaim);
    else await failBoundedProviderTaskRun(db, input.spaceId, runId, error);
  }
  return { ok: false, runId, errorCode: error.code, error: error.message };
}

/**
 * The Run and Job half of a worker's final send admission, inside the caller's admission
 * transaction: the Run row `FOR SHARE` while it is still `running` (the attempt started it; a
 * cancel, cancelling or terminal Run refuses with `run_not_sendable`), then the Job row `FOR UPDATE`
 * under its current claim (`lockCurrentJobClaim`; a reclaimed or cancelled Job refuses with
 * `JobEffectLeaseLost`). Cancel and reclaim lock the same Run and then the same Job row, so each
 * either commits before this admission (which refuses) or waits for its commit.
 */
export async function lockSendableProviderTaskRun(
  db: Queryable,
  spaceId: string,
  runId: string,
  job: JobEnvelopeForHandler,
): Promise<void> {
  const run = (await db.query<{ status: string }>(
    "SELECT status FROM runs WHERE id = $1 AND space_id = $2 FOR SHARE",
    [runId, spaceId],
  )).rows[0];
  if (run?.status !== "running") {
    throw new BoundedProviderTaskError("run_not_sendable", `The bounded ProviderTask Run is '${run?.status ?? "missing"}', not running; refusing to send.`, 409);
  }
  await lockCurrentJobClaim(db, job);
}

/**
 * {@link failBoundedProviderTaskRun} for a worker: in one Run-terminal transaction
 * that locks the Run row and then the Job row under its CURRENT claim (`job`, or the
 * invocation's bound effect authority) — the order queue cancel (`cancelJob`), Run
 * cancel and the send admission (`lockSendableProviderTaskRun`) take. Reclaim and
 * cancel update the same rows, so they order before (and this writes nothing,
 * throwing `JobEffectLeaseLost`) or after it. A Run already terminal or `cancelling`
 * under that lock is its canceller's to settle: nothing is written. A worker that
 * lost its Job never settles the Run its new owner holds.
 */
export async function failBoundedProviderTaskRunUnderClaim(
  db: Queryable,
  spaceId: string,
  runId: string,
  error: { code: string; message: string },
  job?: JobEnvelopeForHandler,
): Promise<void> {
  await underCurrentClaim(db, spaceId, runId, job, tx => failBoundedProviderTaskRun(tx, spaceId, runId, error), { failure: true });
}

/** Runs a worker's failure leaves alone: terminal ones, and `cancelling` (its canceller settles it). */
const NOT_SETTLEABLE_BY_FAILURE = new Set(["succeeded", "failed", "degraded", "cancelled", "orphaned", "cancelling"]);

async function underCurrentClaim(
  db: Queryable,
  spaceId: string,
  runId: string,
  job: JobEnvelopeForHandler | undefined,
  write: (tx: Queryable) => Promise<unknown>,
  options: { failure?: boolean } = {},
): Promise<void> {
  await withRunTerminalOwner(db, async () => [{ space_id: spaceId, id: runId }], async tx => {
    // Run, then Job: never the reverse of a canceller holding the Run while it ends the Job.
    const run = (await tx.query<{ status: string }>(
      "SELECT status FROM runs WHERE id = $1 AND space_id = $2 FOR UPDATE", [runId, spaceId],
    )).rows[0];
    await lockCurrentJobClaim(tx, job);
    // A failure settles only a Run still in flight: a cancel committed first is its canceller's to finish.
    if (options.failure && (!run || NOT_SETTLEABLE_BY_FAILURE.has(run.status))) return;
    await write(tx);
  });
}

/**
 * The one failure terminal for a bounded ProviderTask Run. Exported for the
 * `provider_task_run` job handler, which decides *when* a failed task is final
 * (the job's own retries come first) but not what the record looks like.
 * A committed stop with an active canceller (`cancellationOwnsRun`) is that
 * canceller's to settle as `cancelled`: nothing is written. Callers settling
 * under a Job claim hold the Run row first, so the read is stable.
 */
export async function failBoundedProviderTaskRun(
  db: Queryable,
  spaceId: string,
  runId: string,
  error: { code: string; message: string },
): Promise<void> {
  const runs = new PgRunRepository(db);
  if (await runs.cancellationOwnsRun(spaceId, runId)) return;
  await runs.markRunTerminal({
    run_id: runId,
    space_id: spaceId,
    status: "failed",
    output_json: canonicalRunOutput({ success: false, outputText: "", outputJson: {} }),
    error_json: { error_code: error.code, error_text: error.message.slice(0, 1000) },
    completed_at: new Date().toISOString(),
  });
}
