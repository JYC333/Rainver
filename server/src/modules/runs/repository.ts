import { hasPendingRoomPrompt } from "../hosts/threadDispatchInputs.js";
import { prepareQueuedRoomResume, checkDelegatedStandingContext } from "./roomResume.js";
import { withResumeCheck } from "./resumeCheck.js";
import { roomAgentUseSql, conversationAgentParticipatesSql, lockRoomExecutionAuthority, runExecutionPlacement } from "../rooms/agentUsageSql.js";
import {OperationError} from '../systemActions/operations/errors.js';
import {recordPreparedRunCreation,assertPreparedFreshRunUnlinked,preparedRunTerminalOwner,lockRunProposalTransitions} from '../systemActions/operations/proposalTransitions.js';
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { tryWithDedicatedSessionAdvisoryLock } from "../../db/advisoryLock.js";
import { RunFinalizationBusyError } from "./finalizationErrors.js";
import { resolveServiceActorId, resolveUserActorId } from "../../db/actorResolver.js";
import {
  redactEvidenceText,
  sanitizeErrorJson,
  sanitizeEvidenceJson,
} from "./evidenceRedaction.js";
import {PgConversationRuntimeSessionRepository} from '../sessions/conversationRuntimeSessionRepository.js';
import { assertProjectInSpace } from "../projects/access.js";
import { contentAccessLevelSql, contentReadSql, projectReadAccessSql, proposalReadSql, roomConversationAudienceSql, roomRunReadAccessSql, runReadSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentDecisionFromDb } from "../access/contentAccessQuery.js";
import { RUN_TERMINAL_STATUS_VALUES } from "@rainver/protocol";
import { RUN_CANCELLATION_RECONCILE_JOB, SUPERSEDED_AGENT_RUN_JOB } from "../jobs/agentRunGeneration.js";
import type { RecoveryCursor } from "./recoveryCursor.js";
import type { ContentAccessDecision, ContentAccessLevel } from "../access/contentAccessTypes.js";

const RUN_ACCESS = contentResourceDefinition("run")!;
import {
  addOptionalFilter,
  extractErrorMessage,
  recordValue,
  validateRunCreateInput,
} from "./runRepositoryHelpers.js";
import {
  type ModelProviderSummaryRecord,
  type ProposalSummaryRecord,
  type Queryable,
  type DelegatedChildRunCreateInput,
  RunCreateValidationError,
  type RunChatResultRecord,
  type RunCreateInput,
  type RunEvaluationRecord,
  type RunEventDetailRecord,
  type RunEventInput,
  type RunEventPage,
  type RunEventPageFilters,
  type RunEventRecord,
  type RunFinalizationRecord,
  type RunListFilters,
  type RunRecord,
  type AgentRunRecord,
  type RunAttemptRecord,
  type VisibleRunRecord,
  type RuntimeProfileSelectionSource,
  type RunStepDetailRecord,
  type RunStepInput,
  type RunStepRecord,
  type RunTerminalUpdate,
  type RunExecutionClaim,
} from "./runRepositoryTypes.js";
import {
  taskChecklistFromRunEvaluation,
  taskConfidenceForOutcome,
  taskKnownIssuesFromRunEvaluation,
  taskRecommendationForOutcome,
  taskScoreForOutcome,
  taskSummaryFromRunEvaluation,
} from "./taskEvaluationProjection.js";
import {
  createRunContractSnapshot,
  type RunContractSnapshotInput,
} from "./contractSnapshot.js";
import { assertBudgetSourcesAvailable, checkRunBudget } from "./budgetEnforcement.js";
import { independentPoolOrNull, withQueryableTransaction } from "../routeUtils/common.js";
import { gmailDigestRunAdmits, gmailDigestRunContext, gmailDigestRunTools } from "../sources/gmail/gmailDigests.js";
import { conversationInheritance, NO_CONVERSATION_INHERITANCE, persistConversationInheritance } from "./contextTaint.js";
import { isolatingSensitiveReads } from "./sensitiveRuntimeProfile.js";
import type { VerificationResultRecord } from "./verification/types.js";
import { PgUsageRepository } from "../usage/repository.js";
import { buildRunToolGrants } from "../systemActions/runToolGrants.js";
import { pluginToolPins, runAudience, scenarioOrigin, type RunScenario } from "../plugins/dataAccess.js";
import { lockPluginRoleAgentAdmission, pluginOfAgentRole, pluginRoleAgentRefusal } from "../plugins/agentRoleAdmission.js";
import { isHardTerminalRunStatus } from "./orchestrationResults.js";
import { agentHostResetGenerationSql, agentHostResetLockKey, launchRecordResetSql } from "../hosts/agentHostResetGeneration.js";

/** How many transactions a launch's bind judges in before an unsettled judgement is answered (`LaunchResumeGuard.unsettled`). */
export const BIND_JUDGEMENTS = 3;

/** What a launch frame stated about its isolation; recorded with the launch nonce (ADR 0030). */
/** What a launch bind judges and records in its own transaction (`bindAttemptLaunchAfterResumeCheck`). */
export interface LaunchResumeGuard<R> {
  /** Taken first, before the thread row: a lock that precedes it in its caller's order (`lockPersonalAssistant`). */
  prelock?(db: Queryable): Promise<void>;
  /** The thread row share-locked before the judgement. */
  thread_id: string | null;
  /** For a resume: null when the session may be resumed, otherwise the reason to refuse. */
  refusal?(db: Queryable): Promise<R | null>;
  /**
   * Whether `error`, thrown by `refusal`, means only that its judgement could not settle in this transaction (a route
   * row it judged changed before it was held, `ProviderRouteChangedError`): the bind rolls back and judges again in a
   * new transaction, a bounded number of times. The refusal to answer once none settled; undefined for any other error.
   */
  unsettled?(error: unknown): R | undefined;
  /** After the attempt was bound, in the same transaction: what the bound launch (`launchId`) records about itself. */
  bound?(db: Queryable, launchId: string): Promise<void>;
  /**
   * An in-process stop (cancellation or time limit) of the launch. Seen before the bind, or after it and its record
   * but before the commit, nothing is committed: no launch nonce a stop would wait on the Host for, and no record.
   */
  stopped?(): boolean;
}

export interface LaunchIsolationRecord {
  host_id: string;
  host_kind: string;
  egress_profile: "none" | "default" | "install";
  sandbox_mode: "read_only" | "read_write";
  /** Present when the frame carried the Run's model-only channel (ADR 0030 §4a). */
  model_channel?: "provider_lease";
  /** The CLI profile directory key the frame named, so a later resume can prove it is the same one. */
  profile_key?: string;
}
// `bindAttemptLaunch` adds `host_reset_generation` (`hosts/agentHostResetGeneration.ts`) to the stored record: the
// count of resets of the Run's Agent on that Host when the nonce was bound, never stated by the frame itself.

export {
  RunCreateValidationError,
  type ArtifactSummaryRecord,
  type ModelProviderSummaryRecord,
  type ProposalSummaryRecord,
  type QueryResult,
  type Queryable,
  type DelegatedChildRunCreateInput,
  type RunChatResultRecord,
  type RunCreateInput,
  type RunEvaluationRecord,
  type RunEventDetailRecord,
  type RunEventInput,
  type RunEventPage,
  type RunEventPageFilters,
  type RunEventRecord,
  type RunFinalizationRecord,
  type RunListFilters,
  type RunRecord,
  type AgentRunRecord,
  type RunAttemptRecord,
  type VisibleRunRecord,
  type RunStepDetailRecord,
  type RunStepInput,
  type RunStepRecord,
  type RunTerminalUpdate,
  type RunExecutionClaim,
} from "./runRepositoryTypes.js";

export type { VerificationResultRecord } from "./verification/types.js";

interface RuntimeProfileForRun {
  id: string;
  space_id: string;
  agent_id: string;
  name: string;
  runtime_key: string;
  model_provider_id: string | null;
  model_name: string | null;
  runtime_config_json: unknown;
  runtime_policy_json: unknown;
  enabled: boolean;
  is_default: boolean;
  created_at: string;
  updated_at: string;
}

/**
 * What started one turn of an Agent group: a person's message (`manual`), or
 * the system reporting back on earlier work (`continuation`) with the Run that
 * work came from. A continuation's cause is null when its lineage cannot be
 * verified or it ran past its budget, and it is then unattended.
 */
export type GroupedRunTrigger =
  | { origin: "manual" }
  /** A scheduled turn the server starts on a setup its owner confirmed (a Room's Gmail digest). */
  | { origin: "automation" }
  | { origin: "continuation"; cause_run_id: string | null };

type RunCreateLinks = {
  root_run_id?: string | null;
  run_group_id?: string | null;
  delegation_id?: string | null;
  instructed_by_agent_id?: string | null;
  budget_json?: Record<string, unknown> | null;
  context_policy_json?: Record<string, unknown> | null;
  run_role?: "execution" | "coordinator";
};

export class PgRunRepository {
  private readonly usageRepository: PgUsageRepository;

  constructor(private readonly db: Queryable,private readonly config?:ServerConfig) {
    this.usageRepository = new PgUsageRepository(db);
  }

  private async withRunUsage(run: RunRecord): Promise<RunRecord> {
    return {
      ...run,
      usage: await this.usageRepository.summarizeRunUsage(run.space_id, run.project_id, [run.id]),
    };
  }

  private async withRunsUsage<T extends RunRecord>(runs: T[]): Promise<T[]> {
    const summaries = await this.usageRepository.summarizeRunUsageByRunIds(
      runs[0]?.space_id ?? "",
      runs.map((run) => run.id),
    );
    return runs.map((run) => ({ ...run, usage: summaries.get(run.id) ?? null }));
  }

  static fromConfig(config: ServerConfig): PgRunRepository {
    if (!config.databaseUrl) {
      throw new Error("Run repository requires SERVER_DATABASE_URL");
    }
    return new PgRunRepository(getDbPool(config.databaseUrl),config);
  }

  async recoverStaleRuns(staleAfterSeconds = 3600, now = new Date()): Promise<number> {
    const cutoff = new Date(
      now.getTime() - Math.max(1, staleAfterSeconds) * 1000,
    ).toISOString();
    const completedAt = now.toISOString();
    const orphanedMessage = "Run became orphaned after the server lost its execution registry";
    const orphanedJson = sanitizeErrorJson({
      error_code: "orphaned",
      error_text: "Run was still running after the server lost its execution registry",
    });
    const cancelledMessage = "Run cancellation did not finish before the server lost its execution registry";
    const cancelledJson = sanitizeErrorJson({
      error_code: "cancelled",
      error_text: "Cancel did not complete before the execution registry was lost",
    });
    const candidates=(await this.db.query<{id:string;space_id:string}>(`SELECT id,space_id FROM runs
      WHERE status IN ('running','cancelling') AND started_at IS NOT NULL AND started_at<$1
        AND NOT EXISTS(SELECT 1 FROM run_attempts a WHERE a.run_id=runs.id AND a.space_id=runs.space_id
          AND a.launch_id IS NOT NULL AND a.attempt_number=(SELECT max(b.attempt_number) FROM run_attempts b WHERE b.run_id=runs.id AND b.space_id=runs.space_id))
      ORDER BY id`,[cutoff])).rows;
    let recovered=0;
    for(const candidate of candidates){
      try{recovered+=await withQueryableTransaction(this.db,async db=>{
    const transitions=await lockRunProposalTransitions(db,[candidate],false,true);
    await db.query("SELECT id FROM proposals WHERE space_id=$1 AND created_by_run_id=$2 AND status IN ('pending','staged') ORDER BY id FOR UPDATE NOWAIT",[candidate.space_id,candidate.id]);
    const candidateIds=[candidate.id];
    if(candidateIds.length && !(await db.query('SELECT id FROM runs WHERE id=ANY($1::varchar[]) ORDER BY id FOR NO KEY UPDATE SKIP LOCKED',[candidateIds])).rows.length)return 0;
    const result = await db.query<{ id: string; space_id: string }>(
      `WITH recovered_runs AS (
         UPDATE runs
            SET status = CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE 'orphaned' END,
              error_message = CASE WHEN status = 'cancelling' THEN $5 ELSE $3 END,
              error_json = CASE WHEN status = 'cancelling' THEN $6::jsonb ELSE $4::jsonb END,
              ended_at = $2,
              updated_at = $2
          WHERE id=ANY($7::varchar[]) AND status IN ('running', 'cancelling')
          AND started_at IS NOT NULL
          AND started_at < $1
          -- A dispatched process may outlive this server. Its reclaimed job
          -- must obtain an exact Host exit confirmation before settlement.
          AND NOT EXISTS (
            SELECT 1 FROM run_attempts attempt
             WHERE attempt.run_id = runs.id AND attempt.space_id = runs.space_id
               AND attempt.launch_id IS NOT NULL
               AND attempt.attempt_number = (SELECT max(latest.attempt_number)
                 FROM run_attempts latest WHERE latest.run_id = runs.id AND latest.space_id = runs.space_id)
          )
          RETURNING id, space_id, status, error_json
       ), updated_attempts AS (
         UPDATE run_attempts a
            SET status = r.status,
                error_code = r.error_json->>'error_code',
                error_json = r.error_json,
                ended_at = $2,
                last_activity_at = $2,
                updated_at = $2
           FROM recovered_runs r
          WHERE a.space_id = r.space_id
            AND a.run_id = r.id
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = r.space_id AND candidate.run_id = r.id
            )
       ), rejected_run_proposals AS (
         UPDATE proposals proposal
            SET status = 'rejected',
                updated_at = $2
           FROM recovered_runs run
          WHERE proposal.space_id = run.space_id
            AND proposal.created_by_run_id = run.id
            AND proposal.status IN ('staged', 'pending')
       ), released_execution_locks AS (
         DELETE FROM run_execution_locks execution_lock
          USING recovered_runs run
          WHERE execution_lock.run_id = run.id
       )
       SELECT id, space_id FROM recovered_runs`,
      [
        cutoff,
        completedAt,
        redactEvidenceText(orphanedMessage),
        JSON.stringify(orphanedJson),
        redactEvidenceText(cancelledMessage),
        JSON.stringify(cancelledJson),
        candidateIds,
      ],
    );
    await transitions.finish();
    return result.rowCount ?? result.rows.length;
      });}catch(error){
        if((error as {code?:string}).code==='55P03')continue;
        if(error instanceof OperationError && ['idempotency_in_progress','operation_conflict','operation_approval_mapping_unavailable'].includes(error.code))continue;
        throw error;
      }
    }
    return recovered;
  }

  /**
   * Terminal Runs of a Task that nobody finalized: a queued Run whose job was
   * cancelled or gave up, one that recovery cancelled, one a module ended by
   * hand. Finalization is where a Task's settlement is decided, so the
   * jobs worker finalizes these (`reconcileUnfinalizedTaskRuns`). `orphaned`
   * has its own sweep (`listOrphanedRunIds`).
   */
  async listTaskRunsAwaitingFinalization(limit = 100, after: RecoveryCursor | null = null): Promise<Array<RecoveryCursor & { space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { space_id: string }>(
      `SELECT r.id, r.space_id, r.created_at::text AS created_at
         FROM runs r
        WHERE r.status IN ('succeeded', 'failed', 'degraded', 'cancelled')
          AND EXISTS (SELECT 1 FROM task_runs tr WHERE tr.space_id = r.space_id AND tr.run_id = r.id)
          AND ($2::timestamptz IS NULL OR (r.created_at, r.id) > ($2::timestamptz, $3::varchar))
          AND NOT EXISTS (
            SELECT 1 FROM run_finalizations f
             WHERE f.space_id = r.space_id AND f.run_id = r.id
               AND f.attempt_number = COALESCE((
                 SELECT max(a.attempt_number) FROM run_attempts a
                  WHERE a.space_id = r.space_id AND a.run_id = r.id
               ), 1)
          )
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  /**
   * Runs whose execution owner went away before finalizing them, and whose
   * current attempt has no finalization yet: orphaned Runs, and Runs their
   * backing job ended (`jobs/repository.ts`, `endRunBehindJob`: a job whose
   * retries were exhausted while stuck — `run_abandoned` — or that was
   * cancelled before it ran — `run_cancelled`). Nothing else finalizes the
   * latter, so without this their domain's settlement (a briefing version, a
   * Task) would wait forever. A Run the supervisor leaves orphaned keeps that
   * status after it is finalized, so without the finalization filter a
   * backlog of finished ones would fill every page and starve a newly
   * orphaned Task Run of its only sweep.
   */
  async listOrphanedRunIds(limit = 100, after: RecoveryCursor | null = null): Promise<Array<RecoveryCursor & { space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { space_id: string }>(
      `SELECT r.id, r.space_id, r.created_at::text AS created_at
         FROM runs r
        WHERE ((r.status = 'orphaned' AND r.error_json->>'error_code' = 'orphaned')
            OR (r.status = 'failed' AND r.error_json->>'error_code' = 'run_abandoned')
            OR (r.status = 'cancelled' AND r.error_json->>'error_code' = 'run_cancelled'))
          AND ($2::timestamptz IS NULL OR (r.created_at, r.id) > ($2::timestamptz, $3::varchar))
          AND NOT EXISTS (
            SELECT 1 FROM run_finalizations f
             WHERE f.space_id = r.space_id AND f.run_id = r.id
               AND f.attempt_number = COALESCE((
                 SELECT max(a.attempt_number) FROM run_attempts a
                  WHERE a.space_id = r.space_id AND a.run_id = r.id
               ), 1)
          )
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  /**
   * Persisted cancellation intent survives loss of its request/worker process
   * and of its reconcile Job (exhausted): `cancelling` Runs without an active
   * canceller. Agent Runs, and ProviderTask Runs that never started — no provider
   * reference, so no send to confirm or repeat. A started ProviderTask stop is not swept.
   */
  async listCancellingRunsWithoutCanceller(
    limit = 100,
    after: RecoveryCursor | null = null,
  ): Promise<Array<RecoveryCursor & { space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { space_id: string }>(
      `SELECT r.id, r.space_id, r.created_at::text AS created_at
         FROM runs r WHERE r.status = 'cancelling'
          AND (r.execution_kind = 'agent' OR (r.execution_kind = 'provider_task'
            AND r.started_at IS NULL AND r.provider_task_delivery_id IS NULL))
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.space_id = r.space_id
            AND j.job_type = '${RUN_CANCELLATION_RECONCILE_JOB}' AND j.payload_json->>'run_id' = r.id
            AND j.status IN ('pending', 'claimed', 'running'))
          AND ($2::timestamptz IS NULL OR (r.created_at, r.id) > ($2::timestamptz, $3::varchar))
        ORDER BY r.created_at, r.id LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  /**
   * A committed stop owns this Run's terminal state: it is `cancelling` and its
   * durable canceller (the reconcile Job `run.stop`, Project cancellation and the
   * sweep above ensure) is still active and settles it as `cancelled`. A worker
   * or Job failure then leaves the Run alone. Read under the caller's Run row
   * lock; without such an owner a failure still ends the Run, so it never strands.
   */
  async cancellationOwnsRun(spaceId: string, runId: string): Promise<boolean> {
    const result = await this.db.query(
      `SELECT 1 FROM runs r WHERE r.space_id = $1 AND r.id = $2 AND r.status = 'cancelling'
          AND EXISTS (SELECT 1 FROM jobs j WHERE j.space_id = r.space_id
            AND j.job_type = '${RUN_CANCELLATION_RECONCILE_JOB}' AND j.payload_json->>'run_id' = r.id
            AND j.status IN ('pending', 'claimed', 'running'))`,
      [spaceId, runId],
    );
    return result.rows.length > 0;
  }

  async listTerminalChatRunsAwaitingCompletion(
    limit = 100,
    after: RecoveryCursor | null = null,
  ): Promise<Array<RecoveryCursor & { space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { space_id: string }>(
      `SELECT r.id, r.space_id, r.created_at::text AS created_at
         FROM runs r
        WHERE r.status IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned')
          AND r.model_override_json->'chat_turn'->>'schema_version' = 'chat_turn.v1'
          AND r.model_override_json->>'automatic_handoff_for' IS NULL
          AND ($2::timestamptz IS NULL OR (r.created_at, r.id) > ($2::timestamptz, $3::varchar))
          AND NOT EXISTS (
            SELECT 1
              FROM run_events event
             WHERE event.space_id = r.space_id
               AND event.run_id = r.id
               AND event.event_type = 'chat_completed'
          )
        ORDER BY r.created_at ASC, r.id ASC
        LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  async listWaitingRoomChatRunsAwaitingReply(
    limit = 100,
    after: RecoveryCursor | null = null,
  ): Promise<Array<RecoveryCursor & { space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { space_id: string }>(
      `SELECT run_row.id, run_row.space_id, run_row.created_at::text AS created_at
         FROM runs run_row
        WHERE run_row.status = 'waiting_for_review'
          AND run_row.model_override_json->>'execution_mode' = 'room_conversation.v1'
          AND run_row.model_override_json->'chat_turn'->>'schema_version' = 'chat_turn.v1'
          AND ($2::timestamptz IS NULL OR (run_row.created_at, run_row.id) > ($2::timestamptz, $3::varchar))
          AND NOT EXISTS (
            SELECT 1
              FROM messages message
             WHERE message.space_id = run_row.space_id
               AND message.session_id = run_row.session_id
               AND message.role = 'assistant'
               AND message.run_id = run_row.id
          )
        ORDER BY run_row.created_at ASC, run_row.id ASC
        LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  async createQueuedRun(input: RunCreateInput): Promise<AgentRunRecord> {
    validateRunCreateInput(input);
    return this.createQueuedRunInternal(input);
  }

  async createCoordinatorRun(input: RunCreateInput): Promise<AgentRunRecord> {
    validateRunCreateInput(input);
    return this.createQueuedRunInternal(input, { run_role: "coordinator" });
  }

  async createProviderTaskRun(input: {
    execution_kind: "provider_task";
    space_id: string;
    user_id: string;
    trigger_origin: string;
    run_type: string;
    task: string;
    prompt: string;
    provider_id: string;
    model: string | null;
    control_id: string;
    delivery_id: string;
    invocation_snapshot_id: string;
    /** Bounded tasks owned by a Project carry it, so project-scoped budget and
     * history queries see them without inferring ownership from the contract. */
    project_id?: string | null;
    /** The bounded task's capability identity; never a routing requirement on
     * an Agent, since a ProviderTask Run selects no Agent or Runtime Profile. */
    capability_id?: string | null;
    instruction?: string | null;
    contract_snapshot?: RunContractSnapshotInput;
    started_at?: string;
  }): Promise<{ id: string; space_id: string; execution_kind: "provider_task"; status: string }> {
    const now = input.started_at ?? new Date().toISOString();
    const id = randomUUID();
    const contractSnapshot = createRunContractSnapshot(input.contract_snapshot, now);
    const result = await this.db.query<{
      id: string;
      space_id: string;
      execution_kind: "provider_task";
      status: string;
    }>(
      `INSERT INTO runs (
         id, space_id, agent_id, agent_version_id, execution_kind,
         provider_task_control_id, provider_task_delivery_id, provider_task_snapshot_id,
         run_type, trigger_origin, status, mode, prompt, started_at,
         instructed_by_user_id, model_provider_id, owner_user_id, visibility, access_level,
         required_sandbox_level, contract_snapshot_json, project_id, capability_id, instruction,
         created_at, updated_at
       ) VALUES (
         $1, $2, NULL, NULL, $3, $4, $5, $6,
         $7, $8, 'running', 'live', $9, $10,
         $11, $12, $11, 'space_shared', 'full', 'none', $13::jsonb, $14, $15, $16,
         $10, $10
       ) RETURNING id, space_id, execution_kind, status`,
      [
        id, input.space_id, input.execution_kind, input.control_id, input.delivery_id,
        input.invocation_snapshot_id, input.run_type, input.trigger_origin, input.prompt,
        now, input.user_id, input.provider_id, JSON.stringify(contractSnapshot),
        input.project_id ?? null, input.capability_id ?? null, input.instruction ?? null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("ProviderTask Run insert returned no row");
    recordPreparedRunCreation(this.db,row.space_id,row.id);
    return row;
  }

  /**
   * A bounded ProviderTask Run that exists before its first provider attempt.
   *
   * The mirror of the agent shape's "snapshot required before dispatch": a
   * queued row carries no ModelProvider and no ledger references, and the
   * attempt's `on_started` hook fills all four in the attempt's own
   * transaction (`startQueuedProviderTaskRun`). A Run that must be durable
   * before the work starts — because a worker, not the request, performs it —
   * cannot be created by `createProviderTaskRun`, which inserts `running`
   * with references it does not have yet.
   *
   * Admission is the same one `createQueuedRunWithBudgetAdmission` performs:
   * the budget lock, source validation and the Run row commit as one unit, so
   * a refused admission cannot leave a queued Run behind for the worker.
   */
  async createQueuedProviderTaskRun(input: {
    visibility?: "private" | "space_shared";
    space_id: string;
    user_id: string;
    trigger_origin: string;
    run_type: string;
    /** ProviderTask task name; also the usage-ledger task label. */
    task: string;
    prompt: string;
    instruction?: string | null;
    project_id?: string | null;
    session_id?: string | null;
    /** The bounded task's capability identity; never a routing requirement. */
    capability_id?: string | null;
    contract_snapshot?: RunContractSnapshotInput;
  }): Promise<{ id: string; space_id: string; execution_kind: "provider_task"; status: string }> {
    return withQueryableTransaction(this.db, async (db) => {
      const now = new Date().toISOString();
      const contractSnapshot = createRunContractSnapshot(input.contract_snapshot, now);
      await assertBudgetSourcesAvailable(db, input.space_id, contractSnapshot.budget_sources);
      if (input.project_id) {
        await new PgRunRepository(db).assertOptionalSpaceRef(
          "projects", input.project_id, input.space_id, "Project",
        );
      }
      if(input.session_id)await new PgRunRepository(db).assertOptionalSpaceRef("sessions",input.session_id,input.space_id,"Session");
      const result = await db.query<{
        id: string;
        space_id: string;
        execution_kind: "provider_task";
        status: string;
      }>(
        `INSERT INTO runs (
           id, space_id, agent_id, agent_version_id, execution_kind,
           run_type, trigger_origin, status, mode, prompt, instruction,
           instructed_by_user_id, owner_user_id, visibility, access_level,
           required_sandbox_level, contract_snapshot_json, project_id, capability_id,
           created_at, updated_at, session_id
         ) VALUES (
           $1, $2, NULL, NULL, 'provider_task',
           $3, $4, 'queued', 'live', $5, $6,
           $7, $7, $12, 'full',
           'none', $8::jsonb, $9, $10,
           $11, $11, $13
         ) RETURNING id, space_id, execution_kind, status`,
        [
          randomUUID(), input.space_id, input.run_type, input.trigger_origin,
          input.prompt, input.instruction ?? null, input.user_id,
          JSON.stringify(contractSnapshot), input.project_id ?? null,
          input.capability_id ?? null, now, input.visibility ?? "space_shared", input.session_id ?? null,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error("Queued ProviderTask Run insert returned no row");
      recordPreparedRunCreation(db,row.space_id,row.id);
      return row;
    });
  }

  /**
   * Binds a queued ProviderTask Run to the attempt that is starting it.
   *
   * Called from the ProviderTask attempt's `on_started` hook, so the ledger
   * rows and the Run's references to them commit together — the Run cannot be
   * `running` while pointing at a control record that was rolled back.
   * `WHERE status = 'queued'` is the guard: a second attempt of the same
   * bounded task, or a job retry that found the Run already started, must not
   * re-stamp it, and a Run cancelled while queued must not be started at all.
   */
  async startQueuedProviderTaskRun(input: {
    run_id: string;
    space_id: string;
    provider_id: string;
    control_id: string;
    delivery_id: string;
    invocation_snapshot_id: string;
    started_at?: string;
  }): Promise<boolean> {
    const now = input.started_at ?? new Date().toISOString();
    const result = await this.db.query(
      `UPDATE runs
          SET status = 'running',
              started_at = $3::timestamptz,
              model_provider_id = $4,
              provider_task_control_id = $5,
              provider_task_delivery_id = $6,
              provider_task_snapshot_id = $7,
              updated_at = $3::timestamptz
        WHERE id = $1 AND space_id = $2
          AND execution_kind = 'provider_task'
          AND status = 'queued'`,
      [
        input.run_id, input.space_id, now, input.provider_id,
        input.control_id, input.delivery_id, input.invocation_snapshot_id,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Public admission path for callers that create a logical Run directly.
   * The budget lock, source validation, Run row, and first
   * attempt are committed as one unit so a rejected admission cannot return a
   * queued Run that will only fail later in dispatch.
   */
  async createQueuedRunWithBudgetAdmission(input: RunCreateInput): Promise<AgentRunRecord> {
    validateRunCreateInput(input);
    return withQueryableTransaction(this.db, async (db) => {
      const contractSnapshot = createRunContractSnapshot(
        input.contract_snapshot,
        new Date().toISOString(),
      );
      await assertBudgetSourcesAvailable(db, input.space_id, contractSnapshot.budget_sources);
      return new PgRunRepository(db).createQueuedRun(input);
    });
  }

  async createDelegatedChildRun(input: DelegatedChildRunCreateInput): Promise<AgentRunRecord> {
    if (!input.parent_run_id || !input.root_run_id || !input.run_group_id || !input.delegation_id) {
      throw new RunCreateValidationError("Delegated child runs require parent, root, group, and delegation ids");
    }
    if (!input.instructed_by_agent_id) {
      throw new RunCreateValidationError("Delegated child runs require instructed_by_agent_id");
    }
    return this.createQueuedRunInternal(
      {
        execution_kind: input.execution_kind,
        agent_id: input.agent_id,
        space_id: input.space_id,
        user_id: input.user_id,
        mode: "live",
        run_type: "agent",
        trigger_origin: "delegation",
        session_id: input.session_id ?? null,
        project_folder_id: input.project_folder_id ?? null,
        workspace_location_id: input.workspace_location_id ?? null,
        trust_mode: input.trust_mode ?? null,
        host_task_thread_id: input.host_task_thread_id ?? null,
        project_id: input.project_id ?? null,
        prompt: input.prompt ?? null,
        instruction: input.instruction ?? null,
        scheduled_at: input.scheduled_at ?? null,
        parent_run_id: input.parent_run_id,
        runtime_profile_id: input.runtime_profile_id ?? null,
        runtime_profile_selection_source: input.runtime_profile_selection_source ?? "default",
        capability_id: input.capability_id ?? null,
        capabilities_json: input.capabilities_json ?? null,
        scenario_tool_allowance: input.scenario_tool_allowance ?? null,
        model_override_json: input.model_override_json ?? null,
        contract_snapshot: input.contract_snapshot,
        visibility: input.visibility,
        grantee_user_ids: input.grantee_user_ids,
        allow_system_assistant: input.allow_system_assistant,
      },
      {
        root_run_id: input.root_run_id,
        run_group_id: input.run_group_id,
        delegation_id: input.delegation_id,
        instructed_by_agent_id: input.instructed_by_agent_id,
        budget_json: input.budget_json ?? null,
        context_policy_json: input.context_policy_json ?? null,
      },
    );
  }

  async createGroupedAgentRun(input: {
    execution_kind: "agent";
    agent_id: string;
    space_id: string;
    user_id: string;
    /** The turn's own trigger: the person's message, or a system continuation and its cause. */
    trigger: GroupedRunTrigger;
    parent_run_id: string;
    root_run_id: string;
    run_group_id: string;
    project_folder_id?: string | null;
    session_id?: string | null;
    project_id?: string | null;
    workspace_location_id?: string | null;
    trust_mode?: "sandboxed" | "trusted_host" | null;
    host_task_thread_id?: string | null;
    prompt: string;
    instruction?: string | null;
    runtime_profile_id?: string | null;
    model_override_json?: Record<string, unknown> | null;
    contract_snapshot?: RunContractSnapshotInput;
    budget_json?: Record<string, unknown> | null;
    context_policy_json?: Record<string, unknown> | null;
    visibility?: "private" | "space_shared" | "selected_users";
    grantee_user_ids?: string[];
    capabilities_json?: unknown[] | null;
    scenario_tool_allowance?: readonly string[] | null;
    allow_system_assistant?: boolean;
  }): Promise<AgentRunRecord> {
    if (!input.parent_run_id || !input.root_run_id || !input.run_group_id) {
      throw new RunCreateValidationError("Grouped agent runs require parent, root, and group ids");
    }
    return this.createQueuedRunInternal(
      {
        execution_kind: input.execution_kind,
        agent_id: input.agent_id,
        space_id: input.space_id,
        user_id: input.user_id,
        mode: "live",
        run_type: "agent",
        trigger_origin: input.trigger.origin,
        cause_run_id: input.trigger.origin === "continuation" ? input.trigger.cause_run_id : null,
        session_id: input.session_id ?? null,
        project_folder_id: input.project_folder_id ?? null,
        workspace_location_id: input.workspace_location_id ?? null,
        trust_mode: input.trust_mode ?? null,
        host_task_thread_id: input.host_task_thread_id ?? null,
        project_id: input.project_id ?? null,
        prompt: input.prompt,
        instruction: input.instruction ?? null,
        parent_run_id: input.parent_run_id,
        runtime_profile_id: input.runtime_profile_id ?? null,
        model_override_json: input.model_override_json ?? null,
        contract_snapshot: input.contract_snapshot,
        visibility: input.visibility,
        grantee_user_ids: input.grantee_user_ids,
        capabilities_json: input.capabilities_json ?? null,
        scenario_tool_allowance: input.scenario_tool_allowance ?? null,
        allow_system_assistant: input.allow_system_assistant,
      },
      {
        root_run_id: input.root_run_id,
        run_group_id: input.run_group_id,
        budget_json: input.budget_json ?? null,
        context_policy_json: input.context_policy_json ?? null,
      },
    );
  }

  async linkRunToGroupRoot(input: {
    space_id: string;
    run_id: string;
    run_group_id: string;
    updated_at?: string;
  }): Promise<AgentRunRecord | null> {
    const now = input.updated_at ?? new Date().toISOString();
    const result = await this.db.query<AgentRunRecord>(
      `WITH updated AS (
       UPDATE runs
          SET root_run_id = id,
              run_group_id = $3,
              updated_at = $4::timestamptz
        WHERE space_id = $1 AND id = $2
        RETURNING id, space_id, agent_id, agent_version_id, execution_kind, runtime_profile_id,
                  run_type, status, mode, prompt, instruction,
                  project_folder_id, session_id, parent_run_id, root_run_id, run_group_id,
                  delegation_id, project_id, scheduled_at, runtime_key, capability_id,
                  capabilities_json, model_provider_id, model_override_json,
                  runtime_profile_snapshot_json, required_sandbox_level, contract_snapshot_json, workflow_version_id, trigger_origin,
                  instructed_by_user_id, instructed_by_agent_id, error_message, error_json,
                  output_json, started_at, ended_at, created_at, updated_at,
                  visibility
     )
     SELECT * FROM updated`,
      [input.space_id, input.run_id, input.run_group_id, now],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Admit a new Run in one transaction with a share lock on its Agent row, so
   * a stop (`agent.update` holds that row FOR UPDATE) either commits first
   * and is seen here as "not active", or waits until this Run is queued; the
   * claim then re-reads the status under the same lock before it starts.
   */
  private async createQueuedRunInternal(
    input: RunCreateInput,
    links: RunCreateLinks = {},
  ): Promise<AgentRunRecord> {
    return withQueryableTransaction(this.db, (db) =>
      (db === this.db ? this : new PgRunRepository(db, this.config)).createQueuedRunLocked(input, links));
  }

  private async createQueuedRunLocked(
    input: RunCreateInput,
    links: RunCreateLinks,
  ): Promise<AgentRunRecord> {
    const isCoordinator = links.run_role === "coordinator";
    const agent = await this.getAgentForRun(input.space_id, input.agent_id);
    if (!agent) {
      throw new RunCreateValidationError(
        `Agent '${input.agent_id}' not found in this space`,
        404,
      );
    }
    if (agent.status !== "active") {
      throw new RunCreateValidationError(
        `Agent '${input.agent_id}' is not active`,
        409,
      );
    }
    if (agent.agent_kind === "system_assistant" && input.allow_system_assistant !== true) {
      throw new RunCreateValidationError(
        "The managed Assistant can only run through a Room conversation",
        404,
      );
    }
    if (!agent.current_version_id) {
      throw new RunCreateValidationError(
        `Agent '${input.agent_id}' has no current version. Create an AgentVersion first.`,
        400,
      );
    }
    const agentVersion = await this.getAgentVersionForRun(
      input.space_id,
      input.agent_id,
      agent.current_version_id,
    );
    if (!agentVersion) {
      throw new RunCreateValidationError(
        `AgentVersion '${agent.current_version_id}' does not belong to Agent '${input.agent_id}'`,
        400,
      );
    }
    await this.assertOptionalSpaceRef("project_folders", input.project_folder_id, input.space_id, "Project Folder");
    await this.assertOptionalSpaceRef("workspace_locations", input.workspace_location_id, input.space_id, "Workspace Location");
    await this.assertOptionalSpaceRef("sessions", input.session_id, input.space_id, "Session");
    await this.assertOptionalSpaceRef("projects", input.project_id, input.space_id, "Project");
    // A Run in a Room works in that Room's Project (a Run Group's scope key already
    // ties it there): naming another would authorize it against one Project while it
    // works in another's Room. A Run naming none keeps the Room's Project as its authority.
    if (input.project_id && (input.session_id || links.run_group_id)) {
      const placement = await runExecutionPlacement(this.db, input.space_id, { run_group_id: links.run_group_id ?? null, session_id: input.session_id ?? null });
      if (placement.room_id) {
        const roomProject = (await this.db.query<{ project_id: string }>(
          "SELECT project_id FROM rooms WHERE space_id=$1 AND id=$2", [input.space_id, placement.room_id])).rows[0]?.project_id;
        if (roomProject !== input.project_id) {
          throw new RunCreateValidationError("This Run's Project is not its Room's Project", 409);
        }
      }
    }
    if (input.parent_run_id) {
      // A child reads its parent's context, so the parent must be a Run the
      // creator can read — naming an id is not enough.
      const parent = await this.getVisibleRun(input.space_id, input.user_id, input.parent_run_id);
      if (!parent) {
        throw new RunCreateValidationError(
          `Parent run '${input.parent_run_id}' not found`,
          404,
        );
      }
    }
    if (input.runtime_profile_id) {
      await this.requireRuntimeProfileForRun(
        input.space_id,
        input.agent_id,
        input.runtime_profile_id,
      );
    }
    const runtimeProfileSelectionSource: RuntimeProfileSelectionSource =
      input.runtime_profile_selection_source
      ?? (input.runtime_profile_id ? "explicit" : "default");
    const requiredSandboxLevel = "none";

    const now = new Date().toISOString();
    const contractSnapshot = createRunContractSnapshot({
      ...(input.contract_snapshot ?? { source: { kind: "direct", id: null } }),
      agent_constraints: {
        agent_version_id: agentVersion.id,
        risk_level: agentVersion.risk_level,
        max_run_time_seconds: agentVersion.max_run_time_seconds,
      },
    }, now);
    const capabilitiesJson = normalizeRunCapabilitiesJson(input.capabilities_json);
    // A scenario allowance replaces the Agent's own standing permissions as
    // the allowance side of the intersection — the capability belongs to the
    // place the Run was opened in, not to whichever Agent is standing there.
    // The intersection and its fail-closed behaviour are untouched.
    const runVisibility = input.visibility
      ?? (agent.visibility === "space_shared" ? "space_shared" : "private");
    // The same audience/origin predicates the call-time recheck uses (ADR 0030).
    const scenario = async (): Promise<RunScenario> => ({
      origin: scenarioOrigin({trigger_origin: input.trigger_origin, delegation_id: links.delegation_id ?? null, instructed_by_agent_id: links.instructed_by_agent_id ?? null}),
      instructingUserId: input.user_id,
      audience: await runAudience(this.db, {spaceId: input.space_id, visibility: runVisibility, ownerUserId: input.user_id, sessionId: input.session_id ?? null, granteeUserIds: input.grantee_user_ids}),
    });
    const declaredToolGrants = await buildRunToolGrants(
      capabilitiesJson,
      input.scenario_tool_allowance
        ? { allowed_tools: [...input.scenario_tool_allowance] }
        : agentVersion.tool_permissions_json,
      {db:this.db,spaceId:input.space_id,userId:input.user_id,config:this.config,scenario,sessionId:input.session_id??null},
    );
    const toolGrants = input.trigger_origin === "autonomous"
      ? declaredToolGrants.filter((grant) =>
          grant.action_id !== "authorization.request" && !grant.side_effecting
        )
      // A scheduled Gmail digest Run reads its frozen window and nothing else; nobody is there to approve a request.
      : gmailDigestRunContext({ contract_snapshot_json: contractSnapshot })
        ? declaredToolGrants.filter((grant) => gmailDigestRunTools(gmailDigestRunContext({ contract_snapshot_json: contractSnapshot })!).includes(grant.action_id))
      // A withdrawn private Gmail check (ADR 0033 §6) never gets a tool; such a Run is refused before dispatch.
      : (contractSnapshot.workflow_input_json as {gmail_private_check?:unknown}|undefined)?.gmail_private_check
        ? []
      : ((contractSnapshot.workflow_input_json as {source_goal?:{purpose?:string};material_processing?:unknown}|undefined)?.source_goal?.purpose==='collect'||!!(contractSnapshot.workflow_input_json as {material_processing?:unknown}|undefined)?.material_processing)
        ? declaredToolGrants.filter(grant=>grant.action_id==='source.material.submit'||(!!(contractSnapshot.workflow_input_json as {material_processing?:{investigation?:boolean}}|undefined)?.material_processing?.investigation&&grant.action_id==='source.material.investigate')) : declaredToolGrants;
    const pluginPins = pluginToolPins(this.config, toolGrants);
    // A conversation that already holds sensitive data an earlier Run read (ADR 0030/0032) carries it
    // into this Run's context: inherit the read taint (merge-only), and — for a plugin's sensitive data —
    // stay owner-only and launch isolated or not at all. The two are decided separately (ADR 0033 §6):
    // a Project-bound core read (Gmail) is inherited as taint by every later Run of the conversation, so
    // its mail-derived history keeps the Project's source constraint (private outputs, no
    // Memory), but it is not carried as `sensitive_conversation`: that conversation
    // keeps its own selected runtime, whatever Host it runs on.
    // Each read keeps its real owner (never this Run's instructing person); a conversation whose reads cannot
    // all be determined is inherited with an unknown-owner Gmail read. The
    // owners of other private content earlier Runs held are inherited beside the reads, never as reads.
    const inherited = input.session_id ? await conversationInheritance(this.db, input.space_id, input.session_id) : NO_CONVERSATION_INHERITANCE;
    const isolatingReads = isolatingSensitiveReads(inherited.reads);
    const permissionSnapshotJson = JSON.stringify({
      tool_grants: toolGrants,
      ...(Object.keys(pluginPins).length ? { plugin_tool_pins: pluginPins } : {}),
      ...(isolatingReads.length ? { sensitive_conversation: true } : {}),
      ...(input.scenario_tool_allowance
        ? { scenario_tool_allowance: [...input.scenario_tool_allowance] }
        : {}),
    });
    const runId = randomUUID();
    const modelOverride = {
      ...(input.model_override_json ?? {}),
    };
    // Model, Provider, runtime and installation are Runtime Profile
    // authorities. Keep Run-specific context in this metadata object, but
    // never let a creation caller smuggle deployment choices around routing.
    for (const key of ["model", "reasoning_effort", "installation", "source"]) {
      delete modelOverride[key];
    }
    const modelOverrideJson = Object.keys(modelOverride).length > 0
      ? JSON.stringify(modelOverride)
      : null;
    const runtimeProfileSnapshotJson = null;
    const result = await this.db.query<AgentRunRecord>(
      `INSERT INTO runs (
          id, space_id, agent_id, agent_version_id, run_role,
          requested_runtime_profile_id, runtime_profile_id,
          project_folder_id, session_id, parent_run_id, root_run_id, run_group_id,
          delegation_id, instructed_by_user_id, instructed_by_agent_id,
          run_type, trigger_origin, status, mode, prompt, instruction,
          scheduled_at, created_at, updated_at, runtime_key, capability_id,
                  capabilities_json, model_provider_id, model_override_json, runtime_profile_snapshot_json,
                  required_sandbox_level, owner_user_id, visibility, access_level, project_id,
                  contract_snapshot_json, workflow_version_id, source, runtime_profile_selection_source,
                  permission_snapshot_json, workspace_location_id, trust_mode, host_task_thread_id,
                  execution_kind, cause_run_id
       )
       VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16, $17, 'queued', $18, $19, $20, $21, $22, $22,
          $23, $24, $25::jsonb, $26, $27::jsonb, $28::jsonb, $29,
          $14, $30, $31, $32, $33::jsonb, $34, 'managed', $35,
          $36::jsonb, $37, $38, $39, $40, $41
       )
       RETURNING id, space_id, agent_id, agent_version_id, run_role,
                 requested_runtime_profile_id, runtime_profile_id,
                 execution_kind, runtime_key,
                 run_type, status, mode, prompt, instruction, project_folder_id,
                 session_id, parent_run_id, root_run_id, run_group_id,
                 delegation_id, project_id, scheduled_at,
                 capability_id, capabilities_json, model_provider_id,
                 model_override_json, runtime_profile_snapshot_json,
                 required_sandbox_level, trigger_origin,
                 instructed_by_user_id, instructed_by_agent_id, error_message,
                 error_json, output_json,
                 started_at, ended_at, created_at, updated_at,
                 owner_user_id, visibility, access_level, contract_snapshot_json,
                 workflow_version_id, route_decision_id, runtime_profile_selection_source,
                 permission_snapshot_json, workspace_location_id, trust_mode, host_task_thread_id`,
      [
        runId,
        input.space_id,
        input.agent_id,
        agent.current_version_id,
        links.run_role ?? "execution",
        input.runtime_profile_id ?? null,
        null,
        input.project_folder_id ?? null,
        input.session_id ?? null,
        input.parent_run_id ?? null,
        links.root_run_id ?? input.root_run_id ?? null,
        links.run_group_id ?? null,
        links.delegation_id ?? null,
        input.user_id,
        links.instructed_by_agent_id ?? null,
        input.run_type,
        input.trigger_origin,
        input.mode,
        input.prompt ?? null,
        input.instruction ?? null,
        input.scheduled_at ?? null,
        now,
        null,
        input.capability_id ?? null,
        JSON.stringify(capabilitiesJson),
        null,
        modelOverrideJson,
        runtimeProfileSnapshotJson,
        requiredSandboxLevel,
        runVisibility,
        agent.access_level,
        input.project_id ?? null,
        JSON.stringify(contractSnapshot),
        input.workflow_version_id ?? null,
        runtimeProfileSelectionSource,
        permissionSnapshotJson,
        input.workspace_location_id ?? null,
        input.trust_mode ?? null,
        input.host_task_thread_id ?? null,
        input.execution_kind,
        input.trigger_origin === "continuation" ? input.cause_run_id ?? null : null,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("Run insert returned no row");
    await persistConversationInheritance(this.db, {
      runId: row.id, spaceId: row.space_id, instructingUserId: input.user_id, runVisibility, inherited,
    });
    recordPreparedRunCreation(this.db,row.space_id,row.id);
    if (input.visibility === "selected_users") {
      const granteeUserIds = [...new Set(input.grantee_user_ids ?? [])];
      if (granteeUserIds.length === 0) {
        throw new RunCreateValidationError(
          "selected_users Run visibility requires at least one grantee",
        );
      }
      await this.db.query(
        `INSERT INTO content_access_grants (
           id, space_id, resource_type, resource_id, grantee_user_id,
           granted_by_user_id, access_level, created_at, updated_at,
           revoked_at, revoked_by_user_id
         )
         SELECT gen_random_uuid()::varchar, $1, 'run', $2, grantee.user_id,
                $3, 'full', $5, $5, NULL, NULL
           FROM unnest($4::varchar[]) AS grantee(user_id)
           JOIN space_memberships membership
             ON membership.space_id = $1
            AND membership.user_id = grantee.user_id
            AND membership.status = 'active'
         ON CONFLICT (space_id, resource_type, resource_id, grantee_user_id)
         DO NOTHING`,
        [input.space_id, row.id, input.user_id, granteeUserIds, now],
      );
    }
    if (!isCoordinator) {
      await this.db.query(
        `INSERT INTO run_attempts (
           id, space_id, run_id, attempt_number, status,
           created_at, updated_at
         ) VALUES ($1, $2, $3, 1, 'queued', $4, $4)
         ON CONFLICT (space_id, run_id, attempt_number) DO NOTHING`,
        [randomUUID(), input.space_id, row.id, now],
      );
    }
    return row;
  }

  private async getAgentForRun(
    spaceId: string,
    agentId: string,
  ): Promise<{
    id: string;
    status: string;
    agent_kind: string;
    current_version_id: string | null;
    visibility: string;
    access_level: string;
  } | null> {
    const result = await this.db.query<{
      id: string;
      status: string;
      agent_kind: string;
      current_version_id: string | null;
      visibility: string;
      access_level: string;
    }>(
      `SELECT id, status, agent_kind, current_version_id, visibility, access_level
         FROM agents
        WHERE space_id = $1 AND id = $2
          FOR SHARE`,
      [spaceId, agentId],
    );
    return result.rows[0] ?? null;
  }

  private async requireRuntimeProfileForRun(
    spaceId: string,
    agentId: string,
    runtimeProfileId: string,
  ): Promise<RuntimeProfileForRun> {
    const profile = await this.getRuntimeProfileForRun(spaceId, agentId, runtimeProfileId);
    if (!profile) {
      throw new RunCreateValidationError(
        `Runtime profile '${runtimeProfileId}' not found for Agent '${agentId}' in this space`,
        404,
      );
    }
    if (!profile.enabled) {
      throw new RunCreateValidationError(
        `Runtime profile '${runtimeProfileId}' is disabled`,
        409,
      );
    }
    return profile;
  }

  private async getRuntimeProfileForRun(
    spaceId: string,
    agentId: string,
    runtimeProfileId: string,
  ): Promise<RuntimeProfileForRun | null> {
    const result = await this.db.query<RuntimeProfileForRun>(
      `SELECT id, space_id, agent_id, name, runtime_key, model_provider_id,
              model_name, runtime_config_json,
              runtime_policy_json, enabled, is_default, created_at, updated_at
         FROM agent_runtime_profiles
        WHERE space_id = $1 AND agent_id = $2 AND id = $3
        LIMIT 1`,
      [spaceId, agentId, runtimeProfileId],
    );
    return result.rows[0] ?? null;
  }

  private async getAgentVersionForRun(
    spaceId: string,
    agentId: string,
    versionId: string,
  ): Promise<{
    id: string;
    tool_permissions_json: unknown;
    risk_level: "low" | "medium" | "high" | "critical";
    max_run_time_seconds: number;
  } | null> {
    const result = await this.db.query<{
      id: string;
      tool_permissions_json: unknown;
      risk_level: "low" | "medium" | "high" | "critical";
      max_run_time_seconds: number;
    }>(
      `SELECT id, tool_permissions_json, risk_level, max_run_time_seconds
         FROM agent_versions
        WHERE space_id = $1 AND agent_id = $2 AND id = $3`,
      [spaceId, agentId, versionId],
    );
    return result.rows[0] ?? null;
  }

  private async assertOptionalSpaceRef(
    table: "project_folders" | "workspace_locations" | "sessions" | "projects",
    id: string | null | undefined,
    spaceId: string,
    label: string,
  ): Promise<void> {
    if (!id) return;
    const deletedPredicate = table === "projects" ? " AND deleted_at IS NULL" : "";
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM ${table} WHERE space_id = $1 AND id = $2${deletedPredicate}`,
      [spaceId, id],
    );
    if (result.rows.length === 0) {
      throw new RunCreateValidationError(
        `${label} '${id}' not found in this space`,
        400,
      );
    }
  }

  async getRun(spaceId: string, runId: string): Promise<RunRecord | null> {
    const result = await this.db.query<RunRecord>(
      `SELECT r.id, r.space_id, r.agent_id, r.agent_version_id,
              r.execution_kind, r.runtime_key,
              a.name AS agent_name,
              r.run_role, r.requested_runtime_profile_id,
              r.runtime_profile_id, r.runtime_profile_selection_source,
              av.system_prompt AS system_prompt,
              r.run_type, r.status, r.mode, r.prompt,
              r.instruction, r.project_folder_id, r.workspace_location_id, r.trust_mode, r.host_task_thread_id, r.session_id, r.parent_run_id,
              r.root_run_id, r.run_group_id, r.delegation_id,
              r.project_id, r.scheduled_at, r.runtime_key, r.capability_id,
              r.capabilities_json, r.model_provider_id, r.model_override_json, r.required_sandbox_level,
              r.runtime_profile_snapshot_json, r.permission_snapshot_json,
              COALESCE(r.runtime_profile_snapshot_json->'runtime_config_json', '{}'::jsonb) AS runtime_config_json,
              r.contract_snapshot_json, r.workflow_version_id, r.route_decision_id,
              r.trigger_origin, r.instructed_by_user_id, r.instructed_by_agent_id, r.error_message,
              r.error_json, r.output_json, r.started_at,
              r.ended_at, r.created_at, r.updated_at, r.owner_user_id, r.visibility, r.access_level,
              r.has_context_taint, r.context_taint_json
         FROM runs r
         LEFT JOIN agent_versions av
           ON av.id = r.agent_version_id
          AND av.space_id = r.space_id
          AND av.agent_id = r.agent_id
         LEFT JOIN agents a
           ON a.id = r.agent_id
          AND a.space_id = r.space_id
        WHERE r.space_id = $1 AND r.id = $2`,
      [spaceId, runId],
    );
    return result.rows[0] ? this.withRunUsage(result.rows[0]) : null;
  }

  async getAgentRun(spaceId: string, runId: string): Promise<AgentRunRecord | null> {
    const run = await this.getRun(spaceId, runId);
    return run?.execution_kind === "agent" ? run : null;
  }

  /**
   * The Room rule and the content rule, in the shape a single-row read needs:
   * a non-member gets a 404 rather than a silently filtered row.
   *
   * It calls `roomRunReadAccessSql` rather than restating it. Do not
   * hand-write the join, and do not omit the Room rule from `listRuns`.
   * One definition is what keeps the list and this path in agreement.
   */
  /**
   * The Tasks a Run worked on, by their canonical TaskRun links, limited to
   * those the viewer may read: a link never reveals a Task.
   */
  async linkedTasksForViewer(spaceId: string, runId: string, userId: string): Promise<Array<{ id: string; title: string }>> {
    const result = await this.db.query<{ id: string; title: string }>(
      `SELECT t.id, t.title
         FROM task_runs tr
         JOIN tasks t ON t.id = tr.task_id AND t.space_id = tr.space_id
        WHERE tr.space_id = $1 AND tr.run_id = $2
          AND ${contentReadSql("task", "t", "$3")}
        ORDER BY tr.created_at ASC, t.id ASC`,
      [spaceId, runId, userId],
    );
    return result.rows;
  }

  async getVisibleRun(spaceId: string, userId: string, runId: string): Promise<VisibleRunRecord | null> {
    const roomReadable = await this.db.query<{ allowed: boolean }>(
      `SELECT ${roomRunReadAccessSql("$2", "$1", "$3")} AS allowed`,
      [spaceId, runId, userId],
    );
    if (!roomReadable.rows[0]?.allowed) return null;
    const decision = await contentDecisionFromDb(
      this.db,
      { spaceId, userId },
      "run",
      runId,
    );
    if (decision === "deny") return null;
    const run = await this.getRun(spaceId, runId);
    if(run && !await domainRunReadable(this.db,run,userId))return null;
    return run ? { ...run, effective_access_level: domainRunAccessLevel(run, decision) } : null;
  }

  async listActiveRoomRunIds(spaceId: string, userId: string, roomId: string, sessionId: string): Promise<string[]> {
    const result = await this.db.query<RunRecord>(
      `SELECT r.*
         FROM agent_run_groups g
         JOIN runs r ON r.run_group_id = g.id AND r.space_id = g.space_id
        WHERE g.space_id = $1 AND g.room_id = $2 AND g.session_id = $3
          AND r.execution_kind = 'agent' AND r.status <> ALL($5::varchar[])
          AND ${runReadSql("$4")}
        ORDER BY r.created_at, r.id`,
      [spaceId, roomId, sessionId, userId, RUN_TERMINAL_STATUS_VALUES],
    );
    const ids: string[] = [];
    for (const run of result.rows) {
      if (await domainRunReadable(this.db, run, userId)) ids.push(run.id);
    }
    return ids;
  }

  /**
   * What a conversation directory's `is_running` rests on, from one read: the
   * unfinished agent Runs of each conversation that are not held for review
   * (the predicate of `conversationHasUnfinishedAgentsSql(s, false)`), each
   * with the database-owned `status_version` it had in this read. `runs` names
   * them only when the viewer can read every one; otherwise it is null and only
   * `running` is said, so no unreadable Run is named.
   */
  async conversationRunningRuns(spaceId: string, userId: string, sessionIds: readonly string[]): Promise<Map<string, { running: boolean; runs: Array<{ run_id: string; status_version: number }> | null }>> {
    const out = new Map(sessionIds.map(id => [id, { running: false, runs: [] as Array<{ run_id: string; status_version: number }> | null }]));
    if (!sessionIds.length) return out;
    const result = await this.db.query<RunRecord & { conversation_id: string; sql_readable: boolean; status_version: number }>(
      `SELECT s.id AS conversation_id, r.*, (${runReadSql("$3")}) AS sql_readable
         FROM unnest($2::varchar[]) AS s(id)
         JOIN runs r ON r.space_id = $1
          AND (r.session_id = s.id OR r.run_group_id IN (
            SELECT g.id FROM agent_run_groups g WHERE g.space_id = $1 AND g.session_id = s.id))
        WHERE r.execution_kind = 'agent' AND r.status <> ALL($4::varchar[])
        ORDER BY r.created_at, r.id`,
      [spaceId, sessionIds, userId, [...RUN_TERMINAL_STATUS_VALUES, "waiting_for_review"]],
    );
    for (const { conversation_id: id, sql_readable: readable, ...run } of result.rows) {
      const entry = out.get(id)!;
      entry.running = true;
      if (!entry.runs) continue;
      if (readable && await domainRunReadable(this.db, run as RunRecord, userId)) entry.runs.push({ run_id: run.id, status_version: run.status_version });
      else entry.runs = null;
    }
    return out;
  }

  /**
   * The body level a person holds on an already visible Run in their own
   * right: oversight is excluded, and a Run oversight alone reveals is
   * `deny`. A caller that copies or derives a Run's body into something it
   * keeps (an evaluation case, a workflow) checks this, not the read level,
   * because oversight is audit and must not become a route to copy out.
   */
  async ownRunBodyLevel(run: Pick<RunRecord, "id" | "space_id" | "contract_snapshot_json">, userId: string): Promise<ContentAccessDecision> {
    const decision = await contentDecisionFromDb(this.db, { spaceId: run.space_id, userId }, "run", run.id, { includeOversight: false });
    return decision === "deny" ? "deny" : domainRunAccessLevel(run, decision);
  }

  async readOnlyHostCapabilities(run:RunRecord):Promise<unknown>{
    const profile=run.runtime_profile_snapshot_json as {execution_host_id?:string}|null;
    if(!profile?.execution_host_id)return undefined;
    return (await this.db.query('SELECT capabilities_json FROM hosts WHERE id=$1',[profile.execution_host_id])).rows[0]?.capabilities_json;
  }
  async listRuns(filters: RunListFilters): Promise<VisibleRunRecord[]> {
    await assertProjectInSpace(this.db, filters.space_id, filters.project_id);
    const clauses = [
      "space_id = $1",
      contentReadSql("run", "runs", "$2"),
      // A Room is a visibility boundary (ADR 0018 decision 3), and the content
      // predicate alone does not enforce it: its oversight branch admits a
      // Space owner or admin who is inside the Project but not the Room.
      // The list uses the same Room rule as the detail path. Do not show a
      // Run the detail page then 404s on. Same predicate the Proposal
      // and Artifact reads use, so there is one definition of it.
      roomRunReadAccessSql("runs.id", "runs.space_id", "$2"),
    ];
    const params: unknown[] = [filters.space_id, filters.user_id];
    addOptionalFilter(clauses, params, "status", filters.status);
    addOptionalFilter(clauses, params, "mode", filters.mode);
    addOptionalFilter(clauses, params, "agent_id", filters.agent_id);
    addOptionalFilter(clauses, params, "project_folder_id", filters.project_folder_id);
    addOptionalFilter(clauses, params, "project_id", filters.project_id);
    addOptionalFilter(clauses, params, "workflow_version_id", filters.workflow_version_id);
    addOptionalFilter(clauses, params, "capability_id", filters.capability_id);
    if (filters.run_role) addOptionalFilter(clauses, params, "run_role", filters.run_role);
    else clauses.push("run_role = 'execution'");
    if (filters.exclude_system_assistants) {
      clauses.push(`NOT EXISTS (
        SELECT 1 FROM agents hidden_agent
         WHERE hidden_agent.space_id = runs.space_id
           AND hidden_agent.id = runs.agent_id
           AND hidden_agent.agent_kind = 'system_assistant'
      )`);
    }
    params.push(filters.limit, filters.offset);
    const limitIndex = params.length - 1;
    const offsetIndex = params.length;
    const result = await this.db.query<VisibleRunRecord>(
      `SELECT id, space_id, agent_id, agent_version_id, run_role,
              execution_kind, runtime_key,
              requested_runtime_profile_id, runtime_profile_id, runtime_profile_selection_source,
              run_type, status, mode, prompt, instruction, project_folder_id, workspace_location_id, trust_mode, host_task_thread_id,
              session_id, parent_run_id, root_run_id, run_group_id, delegation_id,
              project_id, scheduled_at, runtime_key,
              capability_id, capabilities_json, model_provider_id, model_override_json,
              runtime_profile_snapshot_json,
              required_sandbox_level, contract_snapshot_json, workflow_version_id, route_decision_id, trigger_origin, instructed_by_user_id,
              instructed_by_agent_id,
              error_message, error_json, output_json, started_at,
              ended_at, created_at, updated_at, owner_user_id, visibility, access_level,
              ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "runs", userExpr: "$2" })} AS effective_access_level
         FROM runs
        WHERE ${clauses.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params,
    );
    const readable:VisibleRunRecord[]=[];
    const at:number[]=[];
    for(const [index,run] of result.rows.entries())if(await domainRunReadable(this.db,run,filters.user_id)){readable.push({...run,effective_access_level:domainRunAccessLevel(run,run.effective_access_level)});at.push(index);}
    // The page read before the domain gate dropped any Run: a caller scanning past this page continues from there.
    if(filters.scan){filters.scan.raw=result.rows.length;filters.scan.at=at;}
    return this.withRunsUsage(readable);
  }

  /** For read models that need their own query against this repository's connection. */
  get queryable(): Queryable {
    return this.db;
  }

  async getModelProviderSummary(
    spaceId: string,
    providerId: string | null | undefined,
  ): Promise<ModelProviderSummaryRecord | null> {
    if (!providerId) return null;
    const result = await this.db.query<ModelProviderSummaryRecord>(
      `SELECT p.id, p.name, p.provider_type, p.default_model, p.enabled, p.credential_id
         FROM model_provider_space_grants g
         JOIN model_providers p ON p.id = g.provider_id
        WHERE g.space_id = $1
          AND g.provider_id = $2
          AND g.enabled = TRUE`,
      [spaceId, providerId],
    );
    return result.rows[0] ?? null;
  }

  async getChatRunResult(
    spaceId: string,
    runId: string,
  ): Promise<RunChatResultRecord | null> {
    const result = await this.db.query<RunChatResultRecord>(
      `SELECT id, space_id, status, output_json, error_json
         FROM runs
        WHERE space_id = $1 AND id = $2`,
      [spaceId, runId],
    );
    return result.rows[0] ?? null;
  }

  async listRunSteps(spaceId: string, runId: string): Promise<RunStepDetailRecord[]> {
    const result = await this.db.query<RunStepDetailRecord>(
      `SELECT id, space_id, run_id, attempt_number, parent_step_id, actor_id, step_index,
              step_type, status, title, project_folder_id, session_id, task_id,
              artifact_id, proposal_id, started_at, ended_at, input_summary,
              output_summary, error_type, error_message, metadata_json,
              created_at, updated_at
         FROM run_steps
        WHERE space_id = $1 AND run_id = $2
        ORDER BY step_index ASC, id ASC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  /** Every event of a Run in order, or only those of `eventTypes` (filtered in SQL, so a long history is not read to be discarded). */
  async listRunEvents(spaceId: string, runId: string, eventTypes?: readonly string[]): Promise<RunEventDetailRecord[]> {
    const result = await this.db.query<RunEventDetailRecord>(
      `SELECT id, space_id, run_id, attempt_number, step_id, actor_id, event_index, event_type,
              status, summary, error_code, error_message, project_folder_id,
              artifact_id, proposal_id, data_exposure_level, trust_level,
              metadata_json, created_at
         FROM run_events
        WHERE space_id = $1 AND run_id = $2
          AND ($3::text[] IS NULL OR event_type = ANY($3::text[]))
        ORDER BY event_index ASC, id ASC`,
      [spaceId, runId, eventTypes ? [...eventTypes] : null],
    );
    return result.rows;
  }

  async listRunEventsPage(
    spaceId: string,
    runId: string,
    filters: RunEventPageFilters,
  ): Promise<RunEventPage> {
    const params: unknown[] = [spaceId, runId, filters.from_event_index];
    const clauses = [
      "space_id = $1",
      "run_id = $2",
      "event_index >= $3",
    ];
    addOptionalFilter(clauses, params, "event_type", filters.event_type);
    addOptionalFilter(clauses, params, "status", filters.status);
    const limitParam = params.length + 1;
    const rows = await this.db.query<RunEventDetailRecord>(
      `SELECT id, space_id, run_id, attempt_number, step_id, actor_id, event_index, event_type,
              status, summary, error_code, error_message, project_folder_id,
              artifact_id, proposal_id, data_exposure_level, trust_level,
              metadata_json, created_at
         FROM run_events
        WHERE ${clauses.join(" AND ")}
        ORDER BY event_index ASC, id ASC
        LIMIT $${limitParam}`,
      [...params, filters.limit],
    );

    const totalParams: unknown[] = [spaceId, runId];
    const totalClauses = ["space_id = $1", "run_id = $2"];
    addOptionalFilter(totalClauses, totalParams, "event_type", filters.event_type);
    addOptionalFilter(totalClauses, totalParams, "status", filters.status);
    const total = await this.db.query<{ total: string | number }>(
      `SELECT COALESCE(MAX(event_index) + 1, 0)::text AS total
         FROM run_events
        WHERE ${totalClauses.join(" AND ")}`,
      totalParams,
    );

    return {
      items: rows.rows,
      total: Number(total.rows[0]?.total ?? 0),
      limit: filters.limit,
      offset: filters.from_event_index,
    };
  }

  /**
   * The non-staged Proposals a finished Run created that this viewer can
   * read, with the same report-derived title withholding as the Proposal collection.
   */
  async listProposalSummaries(
    spaceId: string,
    runId: string,
    viewerUserId: string,
  ): Promise<ProposalSummaryRecord[]> {
    const result = await this.db.query<ProposalSummaryRecord & { payload_json: unknown }>(
      `SELECT proposal.id, proposal.space_id, proposal.proposal_type,
              proposal.status, proposal.title, proposal.visibility, proposal.payload_json,
              proposal.created_at, proposal.preview, proposal.urgency,
              proposal.review_deadline, proposal.expires_at,
              proposal.created_by_run_id
         FROM proposals proposal
         JOIN runs run
           ON run.id = proposal.created_by_run_id
          AND run.space_id = proposal.space_id
        WHERE proposal.space_id = $1
          AND proposal.created_by_run_id = $2
          AND proposal.status <> 'staged'
          AND run.status IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned')
          AND ${proposalReadSql("$3", "proposal")}
        ORDER BY proposal.created_at ASC, proposal.id ASC`,
      [spaceId, runId, viewerUserId],
    );
    if (result.rows.length === 0) return [];
    const { proposalDisplayWithheld, withheldProposalTitle } = await import("../retrieval/proposalReportRelease.js");
    const summaries: ProposalSummaryRecord[] = [];
    for (const { payload_json, ...summary } of result.rows) {
      if (await proposalDisplayWithheld(this.db, { spaceId, userId: viewerUserId }, {
        proposal_type: summary.proposal_type, payload_json,
      })) summary.title = withheldProposalTitle(summary.proposal_type);
      summaries.push(summary);
    }
    return summaries;
  }

  /**
   * The children of a Run that this viewer can read — the same content, Room
   * and domain read gates as `getVisibleRun` — and the rest are not listed.
   * Each carries the viewer's effective access level: a caller that reads a
   * child's prompt checks it with `bodyWithheld`.
   */
  async listChildRuns(spaceId: string, runId: string, viewerUserId: string): Promise<Array<AgentRunRecord & { effective_access_level: ContentAccessLevel }>> {
    const result = await this.db.query<AgentRunRecord & { effective_access_level: ContentAccessLevel }>(
      `SELECT r.id, r.space_id, r.agent_id, r.agent_version_id, r.execution_kind, r.parent_run_id,
              r.root_run_id, r.run_group_id, r.delegation_id, r.status,
              r.run_type, r.trigger_origin, r.mode, r.created_at, r.started_at, r.ended_at,
              r.prompt, r.instruction, r.project_folder_id, r.session_id, r.project_id,
              r.runtime_profile_id, r.runtime_profile_selection_source,
              r.runtime_key, r.model_provider_id, r.required_sandbox_level, r.contract_snapshot_json, r.workflow_version_id,
              r.instructed_by_user_id, r.instructed_by_agent_id, r.error_message, r.visibility, r.capability_id,
              ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "r", userExpr: "$3" })} AS effective_access_level
         FROM runs r
        WHERE r.space_id = $1 AND r.parent_run_id = $2
          AND r.execution_kind = 'agent'
          AND ${contentReadSql("run", "r", "$3")}
          AND ${roomRunReadAccessSql("r.id", "r.space_id", "$3")}
        ORDER BY r.created_at ASC, r.id ASC`,
      [spaceId, runId, viewerUserId],
    );
    const readable: Array<AgentRunRecord & { effective_access_level: ContentAccessLevel }> = [];
    for (const row of result.rows) {
      if (domainRunGated(row)) {
        const full = await this.getRun(spaceId, row.id);
        if (!full || !await domainRunReadable(this.db, full, viewerUserId)) continue;
      }
      readable.push({ ...row, effective_access_level: domainRunAccessLevel(row, row.effective_access_level) });
    }
    return readable;
  }

  async getLatestRunEvaluation(
    spaceId: string,
    runId: string,
  ): Promise<RunEvaluationRecord | null> {
    const result = await this.db.query<RunEvaluationRecord>(
      `SELECT id, space_id, run_id, evaluator_type, evaluator_version,
              outcome_status, failure_layer, failure_reason_code,
              trajectory_status, evidence_json, rule_trace_json, notes,
              evaluated_at
         FROM run_evaluations
        WHERE space_id = $1 AND run_id = $2
        ORDER BY evaluated_at DESC, id DESC
        LIMIT 1`,
      [spaceId, runId],
    );
    return result.rows[0] ?? null;
  }

  async listRunEvaluations(
    spaceId: string,
    runId: string,
  ): Promise<RunEvaluationRecord[]> {
    const result = await this.db.query<RunEvaluationRecord>(
      `SELECT id, space_id, run_id, evaluator_type, evaluator_version,
              outcome_status, failure_layer, failure_reason_code,
              trajectory_status, evidence_json, rule_trace_json, notes,
              evaluated_at
         FROM run_evaluations
        WHERE space_id = $1 AND run_id = $2
        ORDER BY evaluated_at DESC, id DESC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  /**
   * Returns the current attempt's verification results. Rows are persisted
   * per attempt; evaluation and the run detail read model must never treat a
   * prior attempt's checks as evidence for the attempt being finalized, so a
   * retry that failed before verification yields an empty (incomplete) set
   * instead of borrowing the previous attempt's rows.
   */
  async listVerificationResults(
    spaceId: string,
    runId: string,
  ): Promise<VerificationResultRecord[]> {
    const result = await this.db.query<VerificationResultRecord>(
      `SELECT id, space_id, run_id, attempt_number, verifier_type, verifier_version, status,
              summary, evidence_refs_json, details_json, started_at, completed_at, created_at
         FROM verification_results
        WHERE space_id = $1 AND run_id = $2
          AND attempt_number = COALESCE((SELECT max(attempt_number)
                                           FROM run_attempts
                                          WHERE space_id = $1 AND run_id = $2), 1)
        ORDER BY created_at ASC, id ASC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  async bridgeTaskEvaluationForRunEvaluation(
    spaceId: string,
    runEvaluation: RunEvaluationRecord,
  ): Promise<{ taskEvaluationId: string | null; skippedReason: string | null }> {
    const existing = await this.db.query<{ id: string }>(
      `SELECT id
         FROM task_evaluations
        WHERE space_id = $1 AND run_evaluation_id = $2
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [spaceId, runEvaluation.id],
    );
    if (existing.rows[0]) {
      return { taskEvaluationId: existing.rows[0].id, skippedReason: null };
    }

    const link = await this.db.query<{ task_id: string; run_id: string }>(
      `SELECT task_id, run_id
         FROM task_runs
        WHERE space_id = $1 AND run_id = $2
        ORDER BY (role = 'primary') DESC, created_at ASC, id ASC
        LIMIT 1`,
      [spaceId, runEvaluation.run_id],
    );
    const taskRun = link.rows[0];
    if (!taskRun) {
      return { taskEvaluationId: null, skippedReason: "no_task_run_link" };
    }

    const task = await this.db.query<{ id: string }>(
      `SELECT id
         FROM tasks
        WHERE space_id = $1 AND id = $2 AND deleted_at IS NULL`,
      [spaceId, taskRun.task_id],
    );
    if (!task.rows[0]) {
      return { taskEvaluationId: null, skippedReason: "no_task_run_link" };
    }

    const artifacts = await this.db.query<{ id: string }>(
      `SELECT id
         FROM artifacts
        WHERE space_id = $1 AND run_id = $2
        ORDER BY created_at DESC, id DESC`,
      [spaceId, runEvaluation.run_id],
    );
    const outcome = runEvaluation.outcome_status;
    const now = new Date().toISOString();
    const inserted = await this.db.query<{ id: string }>(
      `INSERT INTO task_evaluations (
         id, space_id, task_id, run_id, run_evaluation_id, evaluator_type,
         score, confidence, summary, checklist_json, known_issues_json,
         evidence_artifact_ids, recommendation, created_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'run_evaluation_bridge',
         $6::float, $7::float, $8, $9::jsonb, $10::jsonb,
         $11::jsonb, $12, $13
       )
       RETURNING id`,
      [
        randomUUID(),
        spaceId,
        taskRun.task_id,
        runEvaluation.run_id,
        runEvaluation.id,
        taskScoreForOutcome(outcome),
        taskConfidenceForOutcome(outcome),
        taskSummaryFromRunEvaluation(runEvaluation),
        JSON.stringify(taskChecklistFromRunEvaluation(runEvaluation)),
        JSON.stringify(taskKnownIssuesFromRunEvaluation(runEvaluation)),
        JSON.stringify(artifacts.rows.map((row) => row.id)),
        taskRecommendationForOutcome(outcome),
        now,
      ],
    );
    return { taskEvaluationId: inserted.rows[0]?.id ?? null, skippedReason: null };
  }

  async getLatestRunFinalization(
    spaceId: string,
    runId: string,
  ): Promise<RunFinalizationRecord | null> {
    const result = await this.db.query<RunFinalizationRecord>(
      `SELECT id, space_id, run_id, attempt_number, finalizer_version, status,
              run_evaluation_id, task_evaluation_id, outcome_status,
              failure_layer, failure_reason_code, trajectory_status,
              skipped_reasons_json, error_json, metadata_json, finalized_at,
              created_at, settled_at, settlement_attempts, settlement_json
         FROM run_finalizations
        WHERE space_id = $1 AND run_id = $2
        ORDER BY finalized_at DESC, id DESC
        LIMIT 1`,
      [spaceId, runId],
    );
    return result.rows[0] ?? null;
  }

  async withRunFinalizationLock<T>(
    spaceId: string,
    runId: string,
    attemptNumber: number,
    finalizerVersion: string,
    fn: (repository: PgRunRepository) => Promise<T>,
  ): Promise<T> {
    const lockKey = [
      "run_finalization",
      spaceId,
      runId,
      attemptNumber,
      finalizerVersion,
    ].join(":");
    const acquired = await tryWithDedicatedSessionAdvisoryLock(this.db, lockKey, (lockedDb) =>
      fn(lockedDb === this.db ? this : new PgRunRepository(lockedDb)));
    if (!acquired.acquired) throw new RunFinalizationBusyError();
    return acquired.value;
  }

  /**
   * Records one settlement pass: the reconcilers completed so far, and either
   * the completion gate (every one completed: `settled_at`) or the failure that
   * leaves it owed, with when the sweep may try again. The Agent and its output
   * are not part of settlement and are never redone by it.
   * A later cancellation or newly required step may add obligations to a
   * settled record. Only the attempt's finalization owner records these passes.
   */
  async recordRunSettlement(
    spaceId: string,
    finalizationId: string,
    input: {
      completed: readonly string[];
      failure: { key: string; error_code: string; message: string } | null;
      at: string;
    },
  ): Promise<void> {
    await this.db.query(
      `UPDATE run_finalizations
          SET settlement_attempts = settlement_attempts + 1,
              settled_at = CASE WHEN $4::jsonb IS NULL THEN $5::timestamptz ELSE NULL END,
              settlement_json = jsonb_build_object('completed', $3::jsonb)
                || CASE WHEN $4::jsonb IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
                     'last_failure', $4::jsonb || jsonb_build_object('at', $5::text),
                     -- Backs off with each failed pass, to at most an hour.
                     'next_attempt_at', ($5::timestamptz + make_interval(mins => LEAST(60, power(2, LEAST(6, settlement_attempts))::int)))::text
                   ) END
        WHERE space_id = $1 AND id = $2 AND status = 'completed'`,
      [spaceId, finalizationId, JSON.stringify(input.completed), input.failure ? JSON.stringify(input.failure) : null, input.at],
    );
  }

  /**
   * Completed finalizations of a Run's current attempt whose settlement is still
   * owed and due another try. An earlier attempt's is moot once the Run was
   * retried: that attempt's own finalization settles the Run.
   */
  async listUnsettledFinalizations(
    limit = 50,
    after: RecoveryCursor | null = null,
  ): Promise<Array<RecoveryCursor & { run_id: string; space_id: string }>> {
    const result = await this.db.query<RecoveryCursor & { run_id: string; space_id: string }>(
      `SELECT f.run_id, f.space_id, f.id, f.finalized_at::text AS created_at
         FROM run_finalizations f
         JOIN runs r ON r.id = f.run_id AND r.space_id = f.space_id
        WHERE f.status = 'completed' AND (f.settled_at IS NULL OR EXISTS (
          SELECT 1 FROM host_threads thread
           WHERE thread.dispatch_lock_id = r.id
        ))
          AND COALESCE((f.settlement_json->>'next_attempt_at')::timestamptz, f.finalized_at) <= now()
          AND r.status IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned', 'waiting_for_review')
          AND f.attempt_number = COALESCE((
            SELECT max(a.attempt_number) FROM run_attempts a WHERE a.space_id = f.space_id AND a.run_id = f.run_id
          ), 1)
          AND ($2::timestamptz IS NULL OR (f.finalized_at, f.id) > ($2::timestamptz, $3::varchar))
        ORDER BY f.finalized_at ASC, f.id ASC
        LIMIT $1`,
      [Math.max(1, Math.min(500, Math.trunc(limit))), after?.created_at ?? null, after?.id ?? null],
    );
    return result.rows;
  }

  async getRunFinalizationByVersion(
    spaceId: string,
    runId: string,
    attemptNumber: number,
    finalizerVersion: string,
  ): Promise<RunFinalizationRecord | null> {
    const result = await this.db.query<RunFinalizationRecord>(
      `SELECT id, space_id, run_id, attempt_number, finalizer_version, status,
              run_evaluation_id, task_evaluation_id, outcome_status,
              failure_layer, failure_reason_code, trajectory_status,
              skipped_reasons_json, error_json, metadata_json, finalized_at,
              created_at, settled_at, settlement_attempts, settlement_json
         FROM run_finalizations
        WHERE space_id = $1 AND run_id = $2 AND attempt_number = $3 AND finalizer_version = $4
        LIMIT 1`,
      [spaceId, runId, attemptNumber, finalizerVersion],
    );
    return result.rows[0] ?? null;
  }

  async listRunFinalizations(
    spaceId: string,
    runId: string,
  ): Promise<RunFinalizationRecord[]> {
    const result = await this.db.query<RunFinalizationRecord>(
      `SELECT id, space_id, run_id, attempt_number, finalizer_version, status,
              run_evaluation_id, task_evaluation_id, outcome_status,
              failure_layer, failure_reason_code, trajectory_status,
              skipped_reasons_json, error_json, metadata_json, finalized_at,
              created_at, settled_at, settlement_attempts, settlement_json
         FROM run_finalizations
        WHERE space_id = $1 AND run_id = $2
        ORDER BY finalized_at DESC, id DESC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  async insertRunEvaluation(input: {
    space_id: string;
    run_id: string;
    outcome_status: string;
    failure_layer?: string | null;
    failure_reason_code?: string | null;
    trajectory_status: string;
    evidence_json?: unknown;
    rule_trace_json?: unknown;
    notes?: string | null;
    evaluated_at: string;
    evaluator_type?: string;
    evaluator_version?: string;
  }): Promise<RunEvaluationRecord> {
    const result = await this.db.query<RunEvaluationRecord>(
      `INSERT INTO run_evaluations (
          id, space_id, run_id, evaluator_type, evaluator_version,
          outcome_status, failure_layer, failure_reason_code,
          trajectory_status, evidence_json, rule_trace_json, notes, evaluated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13)
       RETURNING id, space_id, run_id, evaluator_type, evaluator_version,
                 outcome_status, failure_layer, failure_reason_code,
                 trajectory_status, evidence_json, rule_trace_json, notes,
                 evaluated_at`,
      [
        randomUUID(),
        input.space_id,
        input.run_id,
        input.evaluator_type ?? "deterministic_harness",
        input.evaluator_version ?? "harness_eval.v1",
        input.outcome_status,
        input.failure_layer ?? null,
        input.failure_reason_code ?? null,
        input.trajectory_status,
        JSON.stringify(sanitizeEvidenceJson(input.evidence_json ?? {})),
        JSON.stringify(sanitizeEvidenceJson(input.rule_trace_json ?? [])),
        redactEvidenceText(input.notes),
        input.evaluated_at,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("RunEvaluation insert returned no row");
    return row;
  }

  /** The harness evaluation already written for one attempt, if a finalization pass got that far. */
  async getRunEvaluationForAttempt(
    spaceId: string,
    runId: string,
    attemptNumber: number,
    evaluatorVersion = "harness_eval.v1",
  ): Promise<RunEvaluationRecord | null> {
    const result = await this.db.query<RunEvaluationRecord>(
      `SELECT id, space_id, run_id, evaluator_type, evaluator_version,
              outcome_status, failure_layer, failure_reason_code,
              trajectory_status, evidence_json, rule_trace_json, notes,
              evaluated_at
         FROM run_evaluations
        WHERE space_id = $1
          AND run_id = $2
          AND evaluator_version = $3
          AND evidence_json->>'attempt_number' = $4::text
        ORDER BY evaluated_at DESC
        LIMIT 1`,
      [spaceId, runId, evaluatorVersion, String(attemptNumber)],
    );
    return result.rows[0] ?? null;
  }

  async insertRunFinalization(input: {
    space_id: string;
    run_id: string;
    attempt_number: number;
    finalizer_version: string;
    status: "completed" | "failed";
    run_evaluation_id?: string | null;
    task_evaluation_id?: string | null;
    outcome_status?: string | null;
    failure_layer?: string | null;
    failure_reason_code?: string | null;
    trajectory_status?: string | null;
    skipped_reasons_json?: unknown;
    error_json?: unknown;
    metadata_json?: unknown;
    finalized_at: string;
    created_at: string;
  }): Promise<RunFinalizationRecord> {
    const result = await this.db.query<RunFinalizationRecord>(
      `INSERT INTO run_finalizations (
          id, space_id, run_id, attempt_number, finalizer_version, status,
          run_evaluation_id, task_evaluation_id, outcome_status,
          failure_layer, failure_reason_code, trajectory_status,
          skipped_reasons_json, error_json, metadata_json, finalized_at, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
               $13::jsonb, $14::jsonb, $15::jsonb, $16, $17)
       RETURNING id, space_id, run_id, attempt_number, finalizer_version, status,
                 run_evaluation_id, task_evaluation_id, outcome_status,
                 failure_layer, failure_reason_code, trajectory_status,
                 skipped_reasons_json, error_json, metadata_json, finalized_at,
                 created_at, settled_at, settlement_attempts, settlement_json`,
      [
        randomUUID(),
        input.space_id,
        input.run_id,
        input.attempt_number,
        input.finalizer_version,
        input.status,
        input.run_evaluation_id ?? null,
        input.task_evaluation_id ?? null,
        input.outcome_status ?? null,
        input.failure_layer ?? null,
        input.failure_reason_code ?? null,
        input.trajectory_status ?? null,
        JSON.stringify(sanitizeEvidenceJson(input.skipped_reasons_json ?? null)),
        JSON.stringify(sanitizeErrorJson(input.error_json ?? null)),
        JSON.stringify(sanitizeEvidenceJson(input.metadata_json ?? {})),
        input.finalized_at,
        input.created_at,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("RunFinalization insert returned no row");
    return row;
  }

  /**
   * Resolve the Actor row for run evidence, creating it when absent — the
   * Resolve actor precedence: instructing user actor first, then the
   * `agent_run` job actor for job dispatch, otherwise the
   * `run_execution` system actor. `run_steps.actor_id` is a non-null Actor FK,
   * so worker/request identifiers must never be written there directly.
   */
  async resolveRunActorId(
    run: Pick<RunRecord, "space_id" | "instructed_by_user_id">,
    commandSource: string,
  ): Promise<string> {
    if (run.instructed_by_user_id) {
      return resolveUserActorId(this.db, run.space_id, run.instructed_by_user_id);
    }
    return commandSource === "job"
      ? resolveServiceActorId(this.db, run.space_id, "agent_run", "job")
      : resolveServiceActorId(this.db, run.space_id, "run_execution", "system");
  }

  /** Start a queued Agent Run; `null` for every claim that did not start it. See claimRunExecution. */
  async markRunRunning(input: {
    run_id: string;
    space_id: string;
    started_at: string;
    required_sandbox_level?: string | null;
  }): Promise<(AgentRunRecord & { attempt_number: number }) | null> {
    const claim = await this.claimRunExecution(input);
    return claim.outcome === "started" ? claim.run : null;
  }

  /**
   * Claim a queued Agent Run for execution and say why when it is not started.
   * An authorization refusal is decided once, under the Project/Room/
   * conversation locks, and returned as data: the caller settles the Run from
   * it, never from a later unlocked recheck that a restored permission could
   * answer differently (ADR 0033 §6).
   */
  async claimRunExecution(input: {
    run_id: string;
    space_id: string;
    started_at: string;
    pendingRoomPrompt?: boolean;
    required_sandbox_level?: string | null;
  }): Promise<RunExecutionClaim<AgentRunRecord & { attempt_number: number }>> {
    const transaction = input.pendingRoomPrompt ? withResumeCheck : withQueryableTransaction;
    return transaction(this.db,async db=>{
      // Why a claim did not start the Run, read after its locks (the UPDATE's
      // row lock, or the explicit one below) so the reason is current.
      const unclaimed=async():Promise<RunExecutionClaim<AgentRunRecord & { attempt_number: number }>>=>{
        const row=(await db.query<{status:RunRecord["status"];execution_kind:string;waiting_for_quota:boolean}>(
          `SELECT status,execution_kind,COALESCE(output_json,'{}'::jsonb) ? 'waiting_for_quota' AS waiting_for_quota FROM runs WHERE space_id=$1 AND id=$2`,
          [input.space_id,input.run_id])).rows[0];
        if(!row)return {outcome:"not_claimed",reason:"status_changed",status:null};
        if(row.status==="cancelling")return {outcome:"not_claimed",reason:"cancellation_pending",status:row.status};
        if(row.status!=="queued"||row.execution_kind!=="agent")return {outcome:"not_claimed",reason:"status_changed",status:row.status};
        return {outcome:"not_claimed",reason:row.waiting_for_quota?"waiting_for_quota":"not_participant",status:row.status};
      };
      // A refusal settles the Run only while it is still queued under these
      // locks; one another claim already started keeps its own outcome.
      const refused=async(authorization:{error_code?:string;error_message?:string}):Promise<RunExecutionClaim<AgentRunRecord & { attempt_number: number }>>=>{
        await db.query(`SELECT id FROM runs WHERE space_id=$1 AND id=$2 FOR UPDATE`,[input.space_id,input.run_id]);
        const current=await unclaimed();
        if(current.outcome==="not_claimed"&&current.reason!=="status_changed"&&current.reason!=="cancellation_pending"){
          return {outcome:"authorization_rejected",error_code:authorization.error_code,error_message:authorization.error_message};
        }
        return current;
      };
      const candidate=(await db.query<AgentRunRecord & {source_role_id:string|null}>(`SELECT r.*,a.source_role_id FROM runs r LEFT JOIN agents a ON a.space_id=r.space_id AND a.id=r.agent_id WHERE r.space_id=$1 AND r.id=$2`,[input.space_id,input.run_id])).rows[0];
      // The Room the Run executes in, with or without a Run Group: the placement its
      // companion-Agent admission and plugin entry resolve (`runExecutionPlacement`).
      const placement=candidate?await runExecutionPlacement(db,input.space_id,candidate):null;
      const companionPlugin=pluginOfAgentRole(candidate?.source_role_id);
      let roomProjectId:string|null=null;
      if(candidate&&(placement?.room_id||companionPlugin)){
        // Separate lock/read statements get a fresh READ COMMITTED snapshot after
        // a concurrent revocation commits. A predicate in the UPDATE alone can
        // still read the pre-revocation snapshot while waiting on a row lock.
        if(placement?.room_id){
          // The Room's own Project, never the Run's: that is the row an archive locks, and
          // its lock precedes the Room's as everywhere. A Run naming another one is refused below.
          roomProjectId=(await db.query<{project_id:string}>(`SELECT project_id FROM rooms WHERE space_id=$1 AND id=$2`,[input.space_id,placement.room_id])).rows[0]?.project_id??null;
          await lockRoomExecutionAuthority(db,input.space_id,roomProjectId,placement.room_id);
          if(placement.session_id)await new PgConversationRuntimeSessionRepository(db).lockConversation(input.space_id,placement.session_id);
        }
        if (!placement?.room_id && candidate.project_id && companionPlugin === "phd_application"
          && (candidate.contract_snapshot_json as {workflow_input_json?: {phd_search?: unknown}} | null)?.workflow_input_json?.phd_search) {
          // Serialize the claim with a pause, schedule edit or Project authority change.
          await db.query("SELECT id FROM projects WHERE id=$1 AND space_id=$2 FOR SHARE", [candidate.project_id, input.space_id]);
        }
        // A companion Agent's plugin scope and binding stay as decided until this Run is `running`.
        if(companionPlugin)await lockPluginRoleAgentAdmission(db,this.config,companionPlugin,candidate);
      }
      // Every Room entry (ordinary, plugin): the Room's Project must still be active, read as its
      // own statement while its row is share-locked above. Reading an archived Project's history
      // stays open (`projectReadAccessSql`), but an archive (`FOR UPDATE`) that committed first
      // starts nothing there; one that did not waits until this Run is `running`.
      if(candidate&&placement?.room_id){
        // A Run that names a Project other than its Room's (a record from before enqueue refused
        // that) would be authorized against one Project while working in another's Room.
        if(candidate.project_id&&candidate.project_id!==roomProjectId){
          return refused({error_code:"run_project_mismatch",error_message:"This Run names a different Project from its Room, so it was not started."});
        }
        const active=(await db.query(`SELECT 1 FROM rooms r JOIN projects p ON p.space_id=r.space_id AND p.id=r.project_id
           WHERE r.space_id=$1 AND r.id=$2 AND p.status='active' AND p.deleted_at IS NULL`,[input.space_id,placement.room_id])).rowCount;
        if(!active)return refused({error_code:"project_not_active",error_message:"This Project was archived, so the Run was not started."});
      }
      // Every entry (direct, Room, plugin): the Agent row is share-locked last, after the
      // Room/conversation/plugin locks, as its own statement. A stop (`agent.update`, FOR UPDATE)
      // that committed first is read here; one that did not waits until this Run is `running`.
      if(candidate?.agent_id&&candidate.execution_kind==="agent"){
        const agentStatus=(await db.query<{status:string}>(`SELECT status FROM agents WHERE space_id=$1 AND id=$2 FOR SHARE`,[input.space_id,candidate.agent_id])).rows[0]?.status;
        if(agentStatus!=="active")return refused({error_code:"agent_not_active",error_message:"This Agent was stopped, so the Run was not started."});
      }
      if(candidate&&(placement?.room_id||companionPlugin)){
        const authorization=await new PgRunRepository(db,this.config).checkRunExecutionAuthorization(candidate);
        if(!authorization.allowed)return refused(authorization);
      }
    if (candidate && (gmailDigestRunContext(candidate) || gmailPrivateCheckIdOf(candidate.contract_snapshot_json))) {
      const authorization = await new PgRunRepository(db, this.config).checkRunExecutionAuthorization(candidate);
      if (!authorization.allowed) return refused(authorization);
    }
    const preparing = candidate?.status === "queued" && hasPendingRoomPrompt(candidate);
    if (preparing && !await prepareQueuedRoomResume(db, candidate, placement?.room_id ?? null, this.config)) {
      return unclaimed();
    }
    if (candidate?.delegation_id && candidate.status === "queued") await checkDelegatedStandingContext(db, candidate);
    const attemptId = randomUUID();
    const result = await db.query<AgentRunRecord & { attempt_number: number }>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'running',
                started_at = $3,
                updated_at = $3,
                required_sandbox_level = COALESCE($4, required_sandbox_level)
          WHERE space_id = $1 AND id = $2 AND status = 'queued' AND execution_kind = 'agent'
            AND NOT (COALESCE(output_json, '{}'::jsonb) ? 'waiting_for_quota')
            AND ${conversationAgentParticipatesSql("runs.space_id", "runs.session_id", "runs.agent_id")}
          RETURNING id, space_id, agent_id, agent_version_id, execution_kind, runtime_profile_id,
                    runtime_profile_snapshot_json, run_type, status, mode,
                    prompt, instruction, project_folder_id, workspace_location_id, trust_mode, host_task_thread_id, session_id, project_id,
                    parent_run_id, root_run_id, run_group_id, delegation_id,
                    runtime_key, capability_id, capabilities_json, model_provider_id,
                    model_override_json, permission_snapshot_json,
                    required_sandbox_level, contract_snapshot_json, workflow_version_id, trigger_origin, instructed_by_user_id,
                    instructed_by_agent_id, error_message,
                    started_at, ended_at
       )
       , updated_attempt AS (
         UPDATE run_attempts a
            SET status = 'running',
                started_at = $3,
                last_activity_at = $3,
                updated_at = $3
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.status = 'queued'
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
         RETURNING a.id, a.attempt_number
       ), inserted_attempt AS (
         INSERT INTO run_attempts (
           id, space_id, run_id, attempt_number, status,
           started_at, last_activity_at, error_json, created_at, updated_at
         )
         SELECT $5, u.space_id, u.id,
                COALESCE((SELECT max(a.attempt_number)
                            FROM run_attempts a
                           WHERE a.space_id = u.space_id AND a.run_id = u.id), 0) + 1,
                'running', $3, $3,
                jsonb_build_object('error_code', 'attempt_backfilled_on_dispatch'),
                $3, $3
           FROM updated u
          WHERE NOT EXISTS (SELECT 1 FROM updated_attempt)
         ON CONFLICT (space_id, run_id, attempt_number) DO NOTHING
         RETURNING id, attempt_number
       )
       SELECT u.*,
              a.name AS agent_name,
              av.system_prompt AS system_prompt,
              COALESCE(u.runtime_profile_snapshot_json->'runtime_config_json', '{}'::jsonb) AS runtime_config_json,
              -- The attempt this dispatch runs: what its events are tagged with.
              COALESCE((SELECT attempt_number FROM updated_attempt), (SELECT attempt_number FROM inserted_attempt)) AS attempt_number
         FROM updated u
         LEFT JOIN agent_versions av
           ON av.id = u.agent_version_id
          AND av.space_id = u.space_id
          AND av.agent_id = u.agent_id
         LEFT JOIN agents a
           ON a.id = u.agent_id
          AND a.space_id = u.space_id`,
      [
        input.space_id,
        input.run_id,
        input.started_at,
        input.required_sandbox_level ?? null,
        attemptId,
      ],
    );
    const started = result.rows[0];
    if (preparing && !started) throw new Error("Room resume lost its execution claim");
    return started ? { outcome: "started", run: started } : unclaimed();
    });
  }

  async checkRunDispatchContract(
    run: Pick<RunRecord, "space_id" | "id" | "root_run_id" | "contract_snapshot_json">,
  ): Promise<{ allowed: boolean; error_code?: string; error_message?: string }> {
    return checkRunBudget(this.db, run);
  }

  async bindRunToWorkContext(input: {
    run_id: string;
    space_id: string;
    project_id: string | null;
    project_folder_id: string | null;
    agent_id: string;
    runtime_profile_id: string | null;
  }): Promise<AgentRunRecord | null> {
    return withQueryableTransaction(this.db, async (db) => {
      const selected = await db.query<{
        current_version_id: string;
        space_id:string;
        instructed_by_user_id:string|null;
        capabilities_json: unknown;
        trigger_origin: string;
        permission_snapshot_json: unknown;
        tool_permissions_json: unknown;
        id: string;
        visibility: string;
        owner_user_id: string | null;
        session_id: string | null;
        delegation_id: string | null;
        instructed_by_agent_id: string | null;
        contract_snapshot_json: unknown;
      }>(
        `SELECT agent.current_version_id, run.space_id, run.instructed_by_user_id, run.capabilities_json, run.trigger_origin,
                run.permission_snapshot_json, run.id, run.visibility, run.owner_user_id, run.session_id,
                run.delegation_id, run.instructed_by_agent_id, run.contract_snapshot_json,
                version.tool_permissions_json
           FROM runs run
           JOIN agents agent
             ON agent.id=$3 AND agent.space_id=run.space_id
            AND agent.status='active' AND agent.current_version_id IS NOT NULL
            AND ((EXISTS (SELECT 1 FROM sessions usage_session WHERE usage_session.id=run.session_id
              AND usage_session.space_id=run.space_id AND usage_session.room_id IS NOT NULL
              AND ${roomAgentUseSql("agent", "COALESCE(run.instructed_by_user_id, run.owner_user_id)", "usage_session.room_id")}
              AND ${conversationAgentParticipatesSql("run.space_id", "run.session_id", "agent.id")}))
              OR (NOT EXISTS (SELECT 1 FROM sessions usage_session WHERE usage_session.id=run.session_id
                AND usage_session.space_id=run.space_id AND usage_session.room_id IS NOT NULL)
                AND ${contentReadSql("agent", "agent", "COALESCE(run.instructed_by_user_id, run.owner_user_id)")}))
           JOIN agent_versions version
             ON version.id=agent.current_version_id
            AND version.agent_id=agent.id AND version.space_id=agent.space_id
          WHERE run.id=$1 AND run.space_id=$2 AND run.status='queued'
            AND run.execution_kind='agent'
          FOR UPDATE OF run`,
        [input.run_id, input.space_id, input.agent_id],
      );
      const row = selected.rows[0];
      if (!row) return null;
      const declared = Array.isArray(row.capabilities_json) ? row.capabilities_json : [];
      // A Run of the withdrawn private Gmail check (ADR 0033 §6) is never rebound or dispatched.
      if (gmailPrivateCheckIdOf(row.contract_snapshot_json)) return null;
      // Work Context binding may change the selected AgentVersion, but a
      // scenario allowance belongs to the place where the Run was opened.
      // Preserve the snapshotted allowance instead of silently replacing it
      // with the newly bound AgentVersion's standing permissions.
      const scenarioToolAllowance = scenarioToolAllowanceFromSnapshot(
        row.permission_snapshot_json,
      );
      const grants = await buildRunToolGrants(
        declared,
        scenarioToolAllowance !== undefined
          ? { allowed_tools: scenarioToolAllowance }
          : row.tool_permissions_json,
        {db,spaceId:row.space_id,userId:row.instructed_by_user_id??null,config:this.config,scenario:async()=>({
          origin: scenarioOrigin(row),
          instructingUserId: row.instructed_by_user_id,
          audience: await runAudience(db, {spaceId: row.space_id, visibility: row.visibility, ownerUserId: row.owner_user_id, sessionId: row.session_id, runId: row.id}),
        }),sessionId:row.session_id,runId:row.id},
      );
      const toolGrants = row.trigger_origin === "autonomous"
        ? grants.filter((grant) =>
            grant.action_id !== "authorization.request" && !grant.side_effecting
          )
        // A scheduled Gmail digest Run keeps only its frozen read across a rebind, as at creation.
        : gmailDigestRunContext(row)
          ? grants.filter((grant) => gmailDigestRunTools(gmailDigestRunContext(row)!).includes(grant.action_id))
          : grants;
      const updated = await db.query<{ id: string }>(
        `UPDATE runs
            SET agent_id=$3, agent_version_id=$4, project_id=$5,
                project_folder_id=$6, requested_runtime_profile_id=$8,
                runtime_profile_selection_source=CASE WHEN $8::varchar IS NULL THEN 'default' ELSE 'explicit' END,
                permission_snapshot_json=jsonb_set(jsonb_set(
                  COALESCE(permission_snapshot_json, '{}'::jsonb),
                  '{tool_grants}', $7::jsonb, true
                ), '{plugin_tool_pins}', $9::jsonb, true),
                updated_at=now()
          WHERE id=$1 AND space_id=$2 AND status='queued'
          RETURNING id`,
        [
          input.run_id,
          input.space_id,
          input.agent_id,
          row.current_version_id,
          input.project_id,
          input.project_folder_id,
          JSON.stringify(toolGrants),
          input.runtime_profile_id,
          JSON.stringify(pluginToolPins(this.config, toolGrants)),
        ],
      );
      if (!updated.rows[0]) return null;
      return new PgRunRepository(db).getAgentRun(input.space_id, input.run_id);
    });
  }

  async checkRunExecutionAuthorization(
    run: Pick<
      RunRecord,
      | "space_id"
      | "instructed_by_user_id"
      | "project_id"
      | "project_folder_id"
      | "run_group_id"
    > & Partial<Pick<RunRecord, "agent_id" | "session_id" | "id" | "contract_snapshot_json" | "owner_user_id" | "visibility">>,
  ): Promise<{ allowed: boolean; error_code?: string; error_message?: string }> {
    // A Run of the withdrawn private Gmail check (ADR 0033 §6) ends before dispatch: Gmail is read in the
    // conversation itself now, and nothing delivers such a Run's answer any more.
    if (gmailPrivateCheckIdOf(run.contract_snapshot_json)) {
      return { allowed: false, error_code: "gmail_private_check_withdrawn", error_message: "This earlier private Gmail check was withdrawn; ask in the conversation instead." };
    }
    // A digest delivery starts only while its consent and its conversation's whole audience still admit it
    // (the same rule as the scheduler, every Gmail send and settlement); a refusal settles the delivery.
    if (gmailDigestRunContext(run)) {
      const admitted = run.id && run.instructed_by_user_id
        ? await gmailDigestRunAdmits(this.db, { spaceId: run.space_id, ownerUserId: run.instructed_by_user_id, runId: run.id })
        : { ok: false as const, code: "gmail_digest_unavailable" as const };
      if (!admitted.ok) {
        return { allowed: false, error_code: admitted.code, error_message: admitted.code === "gmail_digest_audience_not_owner"
          ? "Automatic application updates run only in the mailbox owner's own private conversation, so they were not run here."
          : admitted.code === "gmail_digest_audience_outside_project"
          ? "Someone who reads this conversation does not work in its Project, so this Gmail digest was not run."
          : admitted.code === "gmail_digest_rule_changed"
          ? "This automatic application update was started for an earlier version of its rule or model, so it was not run; its mail waits for the current one."
          : admitted.code === "gmail_digest_agent_not_in_project"
          ? "Its Agent is no longer on the Project's Agent list, so this Gmail automation was not run."
          : "This Gmail digest no longer has permission to run." };
      }
    }
    // A plugin's companion Agent runs only in a Project and Room where its plugin is set up now.
    const pluginAgent = await pluginRoleAgentRefusal(this.db, this.config, run);
    if (pluginAgent) return { allowed: false, ...pluginAgent };
    if (!run.instructed_by_user_id) return { allowed: true };
    // Where the Run executes: the one resolution claim, companion admission and
    // plugin entry use, so a Run with or without a Run Group is decided by the
    // same Room and conversation. Inside a Room the instructing person must be an
    // active member who reads that conversation (its frozen audience) and the
    // Agent usable there (`roomAgentUseSql`: an active Room Agent, through the
    // person's content read of it or a live Room grant). Reading the Agent
    // alone never admits it into a Room, and a Room grant never reads it.
    const placement = await runExecutionPlacement(this.db, run.space_id, run);
    const result = await this.db.query<{ allowed: boolean }>(
      `SELECT (
          EXISTS (
            SELECT 1
              FROM space_memberships membership
             WHERE membership.space_id = $1
               AND membership.user_id = $2
               AND membership.status = 'active'
          )
          AND (
            $3::varchar IS NULL
            OR ${projectReadAccessSql("$1", "$3", "$2")}
          )
          AND (
            $4::varchar IS NULL
            OR EXISTS (
              SELECT 1
                FROM room_user_members room_member
               WHERE room_member.room_id = $4
                 AND room_member.space_id = $1
                 AND room_member.user_id = $2
                 AND room_member.status = 'active'
            )
          )
          AND ($7::varchar IS NULL OR ${roomConversationAudienceSql("$1", "$7", "$2")})
          AND (
            $5::varchar IS NULL
            OR EXISTS (
              SELECT 1
                FROM project_folders execution_folder
               WHERE execution_folder.id = $5
                 AND execution_folder.space_id = $1
                 AND execution_folder.project_id = $3
                 AND execution_folder.status = 'active'
            )
          )
          AND ($6::varchar IS NULL OR $7::varchar IS NULL OR ${conversationAgentParticipatesSql("$1", "$7", "$6")})
          AND ($6::varchar IS NULL OR EXISTS (
            SELECT 1 FROM agents execution_agent
             WHERE execution_agent.id = $6 AND execution_agent.space_id = $1
               AND execution_agent.status = 'active'
               AND (($4::varchar IS NULL AND ${contentReadSql("agent", "execution_agent", "$2")})
                 OR ($4::varchar IS NOT NULL AND ${roomAgentUseSql("execution_agent", "$2", "$4")}))
          ))
        ) AS allowed`,
      [
        run.space_id,
        run.instructed_by_user_id,
        run.project_id,
        placement.room_id,
        run.project_folder_id,
        run.agent_id ?? null,
        placement.session_id,
      ],
    );
    return result.rows[0]?.allowed
      ? { allowed: true }
      : {
          allowed: false,
          error_code: "run_execution_authorization_revoked",
          error_message: "Run execution authorization is no longer active.",
        };
  }

  async updateRunSandboxLevel(input: {
    run_id: string;
    space_id: string;
    required_sandbox_level: string;
  }): Promise<void> {
    await this.db.query(
      `UPDATE runs
          SET required_sandbox_level = $3, updated_at = now()
        WHERE space_id = $1 AND id = $2 AND status = 'running'`,
      [input.space_id, input.run_id, input.required_sandbox_level],
    );
  }

  async markRunTerminal(input: RunTerminalUpdate): Promise<RunRecord | null> {
    return this.markRunTerminalInternal(input, false);
  }

  async publishRunTerminal(input: RunTerminalUpdate): Promise<RunRecord | null> {
    return this.markRunTerminalInternal(input, true);
  }

  private async markRunTerminalInternal(
    input: RunTerminalUpdate,
    executionOwner: boolean,
  ): Promise<RunRecord | null> {
    const outputJson = sanitizeEvidenceJson(recordValue(input.output_json));
    const errorJson = sanitizeErrorJson(input.error_json ?? {});
    const terminalErrorCode = typeof recordValue(errorJson).error_code === "string"
      ? recordValue(errorJson).error_code as string
      : null;
    return withQueryableTransaction(this.db, async (db) => {
    // Legacy composition owners can already hold Plan/Host/Project rows. They
    // must not acquire a linked request key late. Until those owners pre-admit
    // the complete set, refuse the linked transition rather than invert locks.
    const host=this.db as Queryable&{connect?:unknown;release?:unknown};
    const callerOwns=typeof host.connect!=='function'||typeof host.release==='function';
    const prepared=preparedRunTerminalOwner(db,input.space_id,input.run_id);
    if(prepared)await assertPreparedFreshRunUnlinked(db,input.space_id,input.run_id);
    const transitions=prepared?null:await lockRunProposalTransitions(db,[{id:input.run_id,space_id:input.space_id}],callerOwns);
    if (input.expected_agent_job_id) {
      // Read the generation in a fresh statement after acquiring the same Run
      // lock as the requeue transaction. A wait must see that transaction's Job update.
      await db.query("SELECT id FROM runs WHERE space_id=$1 AND id=$2 FOR UPDATE", [input.space_id, input.run_id]);
    }
    const result = await db.query<RunRecord>(
      `WITH candidate AS (
         SELECT id
           FROM runs
          WHERE space_id = $1
            AND id = $2
            AND status NOT IN ('succeeded', 'failed', 'degraded', 'cancelled', 'orphaned')
            AND ($10::boolean OR NOT EXISTS (
              SELECT 1 FROM run_execution_locks active_lock
               WHERE active_lock.run_id = runs.id
            ))
            AND (NOT $10::boolean OR $3 = 'cancelled' OR status <> 'cancelling')
            AND ($11::integer IS NULL OR (
              status IN ('running', 'cancelling') AND $11 = (
                SELECT max(a.attempt_number) FROM run_attempts a
                 WHERE a.run_id = runs.id AND a.space_id = runs.space_id
              )
            ))
            AND ($12::varchar IS NULL OR NOT EXISTS (
              SELECT 1 FROM jobs WHERE id=$12 AND job_type='agent_run'
                AND payload_json ? '${SUPERSEDED_AGENT_RUN_JOB}'
            ))
          FOR UPDATE
       ), updated AS (
         UPDATE runs run_row
          SET status = $3,
              -- Where the host left the checkout, and the version a read-only
              -- review read, arrive with the diff upload, before this, and what
              -- the output upload carried with it; the terminal output replaces
              -- everything else but keeps those (hosts/repository
              -- recordGitAfter, recordReviewBasis; hosts/runOutputDelivery).
              output_json = CASE
                WHEN jsonb_typeof(run_row.output_json) = 'object'
                THEN $4::jsonb
                  || CASE WHEN run_row.output_json ? 'workspace_after'
                       THEN jsonb_build_object('workspace_after', run_row.output_json->'workspace_after')
                       ELSE '{}'::jsonb END
                  || CASE WHEN run_row.output_json ? 'review_basis'
                       THEN jsonb_build_object('review_basis', run_row.output_json->'review_basis')
                       ELSE '{}'::jsonb END
                  || CASE WHEN run_row.output_json ? 'output_delivery'
                       THEN jsonb_build_object('output_delivery', run_row.output_json->'output_delivery')
                       ELSE '{}'::jsonb END
                ELSE $4::jsonb
              END
              -- The attempt whose output this is, written with it, so a reply finalized from this
              -- output names that attempt's launch even if a retry binds a newer one first.
              || COALESCE((SELECT jsonb_build_object('producing_attempt', max(producing.attempt_number))
                             FROM run_attempts producing
                            WHERE producing.run_id = run_row.id AND producing.space_id = run_row.space_id
                           HAVING max(producing.attempt_number) IS NOT NULL), '{}'::jsonb),
              error_json = $5::jsonb,
              exit_code = $6,
              ended_at = $7,
              updated_at = $7,
              error_message = $8
          FROM candidate
         WHERE run_row.id = candidate.id
        RETURNING run_row.id, run_row.space_id, run_row.agent_id,
                  run_row.agent_version_id, run_row.run_type, run_row.status,
                  run_row.mode, run_row.prompt, run_row.instruction,
                  run_row.project_folder_id, run_row.session_id, run_row.project_id,
                  run_row.parent_run_id, run_row.root_run_id, run_row.run_group_id,
                  run_row.delegation_id, run_row.runtime_key,
                  run_row.model_provider_id, run_row.required_sandbox_level,
                  run_row.trigger_origin, run_row.instructed_by_user_id,
                  run_row.instructed_by_agent_id, run_row.error_message,
                  run_row.output_json, run_row.error_json, run_row.started_at,
                  run_row.ended_at, run_row.host_task_thread_id, run_row.model_override_json
       ), resolved_proposals AS (
         UPDATE proposals proposal
            SET status = CASE
                  WHEN $3 IN ('succeeded', 'degraded') THEN 'pending'
                  ELSE 'rejected'
                END,
                updated_at = $7
           FROM updated u
          WHERE proposal.space_id = u.space_id
            AND proposal.created_by_run_id = u.id
            AND proposal.status = 'staged'
       ), released_lock AS (
         DELETE FROM run_execution_locks execution_lock
          USING updated u
          WHERE $10::boolean
            AND execution_lock.run_id = u.id
       ), updated_attempt AS (
         UPDATE run_attempts a
            SET status = $3,
                error_code = NULLIF($9::text, ''),
                error_json = $5::jsonb,
                exit_code = $6,
                ended_at = $7,
                last_activity_at = $7,
                cancel_confirmed_at = CASE WHEN $3 = 'cancelled' THEN $7 ELSE cancel_confirmed_at END,
                updated_at = $7
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
       )
       SELECT * FROM updated`,
      [
        input.space_id,
        input.run_id,
        input.status,
        JSON.stringify(outputJson),
        JSON.stringify(errorJson),
        input.exit_code ?? null,
        input.completed_at,
        redactEvidenceText(extractErrorMessage(errorJson)),
        terminalErrorCode,
        executionOwner,
        input.expected_attempt_number ?? null,
        input.expected_agent_job_id ?? null,
      ],
    );
    if(transitions)await transitions.finish();
    return result.rows[0] ?? null;
    });
  }

  /**
   * Records the launch nonce on the Run's current attempt before the launch
   * frame leaves. A host's later diff/output upload names this nonce and is
   * accepted only against the attempt it is written on, so there is no
   * attempt to bind to means no launch: the dispatch fails here rather than
   * sending work whose outputs could never be attributed.
   */
  /** False when the Run has no open attempt — it was stopped or settled — so nothing may launch for it. */
  async bindAttemptLaunch(input: { space_id: string; run_id: string; launch_id: string; expected_launch_id?: string | null; expected_attempt_id?: string; isolation?: LaunchIsolationRecord | null }): Promise<boolean> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE run_attempts a
          SET launch_id = $3,
              -- The reset generation of this Run's Agent on the record's Host, read now (ADR 0036 §15): a later reset
              -- makes this launch's sessions unresumable however late its report arrives.
              launch_isolation_json = CASE WHEN $6::jsonb IS NULL THEN NULL
                ELSE $6::jsonb || jsonb_build_object('host_reset_generation', ${agentHostResetGenerationSql(
                  "($6::jsonb->>'host_id')", "(SELECT owner.agent_id FROM runs owner WHERE owner.id = a.run_id AND owner.space_id = a.space_id)")}) END,
              -- Idle column (ADR 0037): an earlier release's proof belongs to its own launch; a rebind clears it so its check holds.
              model_proof_json = CASE WHEN a.launch_id IS NOT DISTINCT FROM $3 THEN a.model_proof_json END,
              updated_at = now()
        WHERE a.space_id = $1 AND a.run_id = $2
          AND a.status IN ('queued', 'running')
          -- A cancellation is read from the attempt and its Run, not only the attempt's status.
          AND a.cancel_requested_at IS NULL
          AND EXISTS (SELECT 1 FROM runs owner WHERE owner.id = a.run_id AND owner.space_id = a.space_id
                        AND owner.status IN ('queued', 'running'))
          AND (a.launch_id IS NULL OR a.launch_id = $3 OR a.launch_id = $4::varchar)
          AND ($5::varchar IS NULL OR a.id = $5)
          AND a.attempt_number = (
            SELECT max(candidate.attempt_number)
              FROM run_attempts candidate
             WHERE candidate.space_id = $1 AND candidate.run_id = $2
          )
        RETURNING a.id`,
      [input.space_id, input.run_id, input.launch_id, input.expected_launch_id ?? null, input.expected_attempt_id ?? null,
        input.isolation ? JSON.stringify({ ...input.isolation, launch_id: input.launch_id }) : null],
    );
    return result.rowCount === 1;
  }

  /**
   * `bindAttemptLaunch` after `guard` judged, in the same transaction, whether the vendor session the frame hands
   * the CLI may still be resumed (ADR 0036 §14). The thread row is share-locked first, so the judgement and the
   * bind are serialized with every write to that row: a reset, retirement or archive that committed before this
   * lock is seen by the judgement and nothing is bound; one that comes later waits for this commit and applies to
   * the launch already bound as to any launch in flight. Lock order: the guard's prelock (the personal Assistant's
   * per-person lock), the `host_threads` row, what the judgement locks (a personal Assistant's Session row for
   * update, then its source Spaces), then this Run's `run_attempts` row; no transaction takes an attempt row and
   * then a thread row (thread settlement share-locks the `runs` row, never an attempt). Nothing here waits on a
   * Host. `refusal` is the guard's answer when it refused; `bound` runs only when this transaction bound the launch.
   *
   * A judgement that could not settle (`guard.unsettled`: a route it judged changed while it was judged) rolls the
   * whole transaction back — nothing bound, nothing recorded, no frame sent — and is judged again from the start in a
   * new one, up to {@link BIND_JUDGEMENTS} times: what the new judgement finds (a refusal, a stop, a newer session, or
   * a session that may still be resumed) is answered exactly as on a first judgement; a stop asked between two
   * judgements is answered as a stop. When none settles, the guard's unsettled refusal is answered — a refusal that
   * judged nothing stale, so it keeps the session and its retained context for the next attempt. A caller's open
   * transaction cannot be rolled back here, so in it the first unsettled judgement is final.
   */
  async bindAttemptLaunchAfterResumeCheck<R>(
    input: Parameters<PgRunRepository["bindAttemptLaunch"]>[0],
    guard: LaunchResumeGuard<R>,
  ): Promise<{ bound: boolean; refusal: R | null }> {
    const stoppedInBind = Symbol("stopped");
    const transaction = guard.refusal ? withResumeCheck : withQueryableTransaction;
    const judgements = independentPoolOrNull(this.db) ? BIND_JUDGEMENTS : 1;
    for (let judgement = 1; ; judgement++) {
      try {
        return await transaction(this.db, async (tx) => {
          await guard.prelock?.(tx);
          if (guard.thread_id) await tx.query("SELECT 1 FROM host_threads WHERE id = $1 FOR SHARE", [guard.thread_id]);
          const refusal = guard.refusal ? await guard.refusal(tx) : null;
          if (refusal !== null) return { bound: false, refusal };
          if (guard.stopped?.()) return { bound: false, refusal: null };
          const bound = await new PgRunRepository(tx, this.config).bindAttemptLaunch(input);
          // Only a launch this transaction bound records anything: a stop or newer launch committed first refused the bind.
          if (bound) await guard.bound?.(tx, input.launch_id);
          // A stop seen now rolls the bind and its record back: the frame will not leave.
          if (bound && guard.stopped?.()) throw stoppedInBind;
          return { bound, refusal: null };
        });
      } catch (error) {
        if (error === stoppedInBind) return { bound: false, refusal: null };
        const unsettled = guard.unsettled?.(error);
        if (unsettled === undefined) throw error;
        // A stop asked meanwhile is answered as a stop, before another transaction is judged.
        if (guard.stopped?.()) return { bound: false, refusal: null };
        if (judgement >= judgements) return { bound: false, refusal: unsettled };
      }
    }
  }

  /**
   * Gives back a bound launch whose frame never left (a stop seen after the bind committed, before dispatch): the
   * attempt names no launch again, so a stop reads no Host launch to wait for. Only this exact nonce is cleared.
   */
  async releaseUnsentLaunch(input: { space_id: string; run_id: string; launch_id: string }): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE run_attempts SET launch_id = NULL, launch_isolation_json = NULL, model_proof_json = NULL, updated_at = now()
        WHERE space_id = $1 AND run_id = $2 AND launch_id = $3`,
      [input.space_id, input.run_id, input.launch_id],
    );
    return result.rowCount === 1;
  }

  async getLatestRunAttempt(spaceId: string, runId: string): Promise<RunAttemptRecord | null> {
    const result = await this.db.query<RunAttemptRecord>(
      `SELECT id, space_id, run_id, attempt_number, status,
              started_at, ended_at, last_activity_at,
              cancel_requested_at, cancel_confirmed_at, exit_code,
              error_code, error_json, launch_id, launch_isolation_json->>'host_id' AS launch_host_id, created_at, updated_at
         FROM run_attempts
        WHERE space_id = $1 AND run_id = $2
        ORDER BY attempt_number DESC
        LIMIT 1`,
      [spaceId, runId],
    );
    return result.rows[0] ?? null;
  }

  async listRunAttempts(spaceId: string, runId: string): Promise<RunAttemptRecord[]> {
    const result = await this.db.query<RunAttemptRecord>(
      `SELECT id, space_id, run_id, attempt_number, status,
              started_at, ended_at, last_activity_at,
              cancel_requested_at, cancel_confirmed_at, exit_code,
              error_code, error_json, launch_id, created_at, updated_at
         FROM run_attempts
        WHERE space_id = $1 AND run_id = $2
        ORDER BY attempt_number DESC, id ASC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  async listRunSupervisorDecisions(spaceId: string, runId: string): Promise<Record<string, unknown>[]> {
    const result = await this.db.query<Record<string, unknown>>(
      `SELECT decision.id, decision.space_id, decision.run_id,
              decision.attempt_id, decision.decision, decision.reason_code,
              next_attempt_number, total_estimated_cost_usd, max_cost_usd,
              decision.metadata_json, decision.created_at
         FROM run_supervisor_decisions decision
         JOIN run_attempts attempt
           ON attempt.id = decision.attempt_id
          AND attempt.space_id = decision.space_id
        WHERE decision.space_id = $1 AND decision.run_id = $2
        ORDER BY attempt.attempt_number DESC, decision.id ASC`,
      [spaceId, runId],
    );
    return result.rows;
  }

  async markRunCancelling(input: {
    run_id: string;
    space_id: string;
    requested_at: string;
    reason?: string | null;
    requested_by_user_id?: string | null;
  }): Promise<RunRecord | null> {
    const errorJson = sanitizeErrorJson({
      error_code: "run_cancel_requested",
      error_text: input.reason ?? "Run cancellation requested.",
      requested_by_user_id: input.requested_by_user_id ?? null,
    });
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'cancelling',
                error_json = $3::jsonb,
                error_message = $4,
                updated_at = $5
          WHERE space_id = $1
            AND id = $2
            AND status IN ('queued', 'running', 'waiting_for_review', 'waiting_for_dependency', 'cancelling')
          RETURNING id, space_id, agent_id, agent_version_id, run_type, status, mode,
                    prompt, instruction, project_folder_id, session_id, project_id,
                    parent_run_id, root_run_id, run_group_id, delegation_id,
                    runtime_key, model_provider_id, required_sandbox_level,
                    trigger_origin, instructed_by_user_id, instructed_by_agent_id,
                    error_message, started_at, ended_at
       ), updated_attempt AS (
         UPDATE run_attempts a
            SET status = 'cancelling',
                cancel_requested_at = $5,
                error_code = 'run_cancel_requested',
                error_json = $3::jsonb,
                updated_at = $5
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
       )
       SELECT * FROM updated`,
      [
        input.space_id,
        input.run_id,
        JSON.stringify(errorJson),
        redactEvidenceText(input.reason ?? "Run cancellation requested."),
        input.requested_at,
      ],
    );
    return result.rows[0] ?? null;
  }

  async requeueRunForRetry(input: {
    run_id: string;
    space_id: string;
    updated_at: string;
    reason_code: string;
    attempt_number: number;
  }): Promise<RunRecord | null> {
    const attemptId = randomUUID();
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'queued',
                started_at = NULL,
                ended_at = NULL,
                error_json = jsonb_build_object(
                  'error_code', 'supervisor_retry_scheduled',
                  'reason_code', $4::text,
                  'attempt_number', $5::int
                ),
                error_message = $4,
                updated_at = $3
          WHERE space_id = $1
            AND id = $2
            AND status IN ('failed', 'degraded', 'orphaned')
            AND NOT EXISTS (
              SELECT 1 FROM run_execution_locks execution_lock
               WHERE execution_lock.run_id = runs.id
            )
          RETURNING id, space_id, agent_id, agent_version_id, runtime_profile_id,
                    run_type, status, mode, prompt, instruction, project_folder_id,
                    session_id, project_id, parent_run_id, root_run_id,
                    run_group_id, delegation_id, runtime_key, model_provider_id,
                    required_sandbox_level, trigger_origin, instructed_by_user_id,
                    instructed_by_agent_id, error_message, error_json,
                    started_at, ended_at, owner_user_id, visibility, access_level,
                    contract_snapshot_json, workflow_version_id
       ), inserted_attempt AS (
         INSERT INTO run_attempts (
           id, space_id, run_id, attempt_number, status,
           created_at, updated_at
         )
         SELECT $6, space_id, id, $5, 'queued', $3, $3
           FROM updated
         ON CONFLICT (space_id, run_id, attempt_number) DO NOTHING
       )
       SELECT * FROM updated`,
      [input.space_id, input.run_id, input.updated_at, input.reason_code, input.attempt_number, attemptId],
    );
    return result.rows[0] ?? null;
  }

  async holdRunForSupervisorReview(input: {
    run_id: string;
    space_id: string;
    updated_at: string;
    reason_code: string;
    message: string;
  }): Promise<RunRecord | null> {
    const errorJson = sanitizeErrorJson({
      error_code: input.reason_code,
      error_text: input.message,
      supervisor_review: true,
    });
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'waiting_for_review',
                error_json = COALESCE(error_json,'{}'::jsonb) || $3::jsonb || jsonb_build_object('supervisor_failure',COALESCE(error_json,'{}'::jsonb)),
                error_message = COALESCE(error_message,$4),
                updated_at = $5
          WHERE space_id = $1
            AND id = $2
            AND status IN ('failed', 'degraded', 'orphaned')
          RETURNING id, space_id, agent_id, agent_version_id, run_type, status,
                    mode, prompt, instruction, project_folder_id, session_id,
                    project_id, parent_run_id, root_run_id, run_group_id,
                    delegation_id, runtime_key, model_provider_id,
                    required_sandbox_level, trigger_origin, instructed_by_user_id,
                    instructed_by_agent_id, error_message, error_json,
                    started_at, ended_at, owner_user_id, visibility, access_level,
                    contract_snapshot_json, workflow_version_id
       ), updated_attempt AS (
         UPDATE run_attempts a
            SET status = 'waiting_for_review',
                error_code = $6,
                -- The outcome this attempt had before the hold, so the resume
                -- that opens the next attempt can give it back.
                error_json = COALESCE(a.error_json,'{}'::jsonb) || $3::jsonb || jsonb_build_object('held_from_status', a.status,'supervisor_failure',COALESCE(a.error_json,'{}'::jsonb)),
                last_activity_at = $5,
                updated_at = $5
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
       )
       SELECT * FROM updated`,
      [
        input.space_id,
        input.run_id,
        JSON.stringify(errorJson),
        redactEvidenceText(input.message),
        input.updated_at,
        input.reason_code,
      ],
    );
    return result.rows[0] ?? null;
  }

  async markRunWaitingForReview(input: {
    run_id: string;
    space_id: string;
    approval_code: string;
    message: string;
    /** The gate's risk; it decides who may grant the approval on resume. */
    risk_level: string;
    paused_at: string;
  }): Promise<RunRecord | null> {
    const errorJson = sanitizeErrorJson({
      error_code: input.approval_code,
      error_text: input.message,
      risk_level: input.risk_level,
    });
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
       UPDATE runs
          SET status = 'waiting_for_review',
              error_json = $3::jsonb,
              error_message = $4,
              updated_at = $5
        WHERE space_id = $1
          AND id = $2
          AND status = 'running'
        RETURNING id, space_id, agent_id, agent_version_id, run_type, status, mode,
                  prompt, instruction, project_folder_id, session_id, project_id,
                  parent_run_id, root_run_id, run_group_id, delegation_id,
                  runtime_key, model_provider_id,
                  required_sandbox_level, trigger_origin, instructed_by_user_id,
                  instructed_by_agent_id, error_message, started_at, ended_at
       ), updated_attempt AS (
         UPDATE run_attempts a
            SET status = 'waiting_for_review',
                error_code = $6,
                error_json = $3::jsonb,
                last_activity_at = $5,
                updated_at = $5
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
       )
       SELECT * FROM updated`,
      [
        input.space_id,
        input.run_id,
        JSON.stringify(errorJson),
        redactEvidenceText(input.message),
        input.paused_at,
        input.approval_code,
      ],
    );
    return result.rows[0] ?? null;
  }

  /** Serialize concurrent ready reads after authorization. A failed release
   * never consumes the result. Explicit run_ids can always retrieve it again. */
  async claimReadyResults(space: string, receiver: string, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set();
    const result = await this.db.query<{claimed: string[]}>(
      `WITH locked AS (
         SELECT id, COALESCE(output_json->'waiting_for_results'->'delivered_run_ids','[]'::jsonb) AS seen
           FROM runs WHERE space_id=$1 AND id=$2 AND status='running' FOR UPDATE
       ), delivery AS (
         SELECT id, seen, ARRAY(SELECT i FROM unnest($3::text[]) AS item(i) WHERE NOT seen ? i) AS fresh
           FROM locked
       )
       UPDATE runs r SET output_json=jsonb_set(COALESCE(r.output_json,'{}'::jsonb),'{waiting_for_results}',
          COALESCE(r.output_json->'waiting_for_results','{}'::jsonb) ||
          jsonb_build_object('delivered_run_ids',d.seen || to_jsonb(d.fresh))), updated_at=now()
         FROM delivery d WHERE r.id=d.id AND r.space_id=$1 AND cardinality(d.fresh)>0
         RETURNING d.fresh AS claimed`, [space, receiver, ids],
    );
    return new Set(result.rows[0]?.claimed ?? []);
  }

  async parkRunForDependencyResults(input: {
    run_id: string;
    space_id: string;
    run_group_id: string;
    scope: string | null;
    reason: string | null;
    resume_instruction: string | null;
    depends_on_run_ids: string[];
    paused_at: string;
  }): Promise<{
    status: "waiting" | "ready" | "run_not_running" | "dependencies_changed" | "dependency_cycle";
    dependency_statuses: Array<{ id: string; status: string }>;
    delivered_run_ids?: string[];
    current_status?: string;
  }> {
    const dependsOnRunIds = [...new Set(input.depends_on_run_ids)];
    if (dependsOnRunIds.length === 0 || dependsOnRunIds.includes(input.run_id)) {
      return { status: "dependencies_changed", dependency_statuses: [] };
    }
    return withQueryableTransaction(this.db, async (db) => {
      // Lock dependency rows before changing the waiter. A completion either
      // commits first (and is observed below as terminal), or waits until the
      // waiter is durable and its lifecycle projector can see it. Do not read
      // child status and then park before taking the lock. The wakeup would be lost.
      const lockedDependencies = await db.query<{ id: string; status: string }>(
        `SELECT id, status
           FROM runs
          WHERE space_id = $1
            AND run_group_id = $2
            AND id = ANY($3::varchar[])
          ORDER BY id
          FOR UPDATE`,
        [input.space_id, input.run_group_id, dependsOnRunIds],
      );
      if (lockedDependencies.rows.length !== dependsOnRunIds.length) {
        return { status: "dependencies_changed", dependency_statuses: lockedDependencies.rows };
      }

      const currentRun = await db.query<{ status: string; run_group_id: string | null; delivered: string[] | null }>(
        `SELECT status, run_group_id, output_json#>'{waiting_for_results,delivered_run_ids}' AS delivered
           FROM runs
          WHERE space_id = $1 AND id = $2
          FOR UPDATE`,
        [input.space_id, input.run_id],
      );
      const current = currentRun.rows[0];
      if (!current || current.run_group_id !== input.run_group_id) {
        return { status: "dependencies_changed", dependency_statuses: lockedDependencies.rows };
      }
      if (current.status !== "running") {
        return {
          status: "run_not_running",
          dependency_statuses: lockedDependencies.rows,
          current_status: current.status,
        };
      }
      if (lockedDependencies.rows.every((dependency) => isHardTerminalRunStatus(dependency.status))) {
        return { status: "ready", dependency_statuses: lockedDependencies.rows,
          delivered_run_ids: Array.isArray(current.delivered) ? current.delivered : [] };
      }
      // A dependency already waiting, directly or through others, for this Run
      // would never be woken: each waits for the other to end. A later
      // recipient of the same message is parked behind the first at creation,
      // so the first waiting on `current_turn` closes exactly that loop.
      const cycle = await db.query<{ waits_on_waiter: boolean }>(
        `WITH RECURSIVE waits(id) AS (
           SELECT unnest($3::varchar[])
           UNION
           SELECT next.id
             FROM waits
             JOIN runs r ON r.space_id = $1 AND r.id = waits.id
             CROSS JOIN LATERAL jsonb_array_elements_text(
               CASE WHEN jsonb_typeof(r.output_json->'waiting_for_results'->'depends_on_run_ids') = 'array'
                    THEN r.output_json->'waiting_for_results'->'depends_on_run_ids'
                    ELSE '[]'::jsonb END
             ) AS next(id)
            WHERE r.status = 'waiting_for_dependency'
              AND r.output_json->'waiting_for_results'->>'status' = 'waiting'
         )
         SELECT EXISTS (SELECT 1 FROM waits WHERE id = $2) AS waits_on_waiter`,
        [input.space_id, input.run_id, dependsOnRunIds],
      );
      if (cycle.rows[0]?.waits_on_waiter) {
        return { status: "dependency_cycle", dependency_statuses: lockedDependencies.rows };
      }
      const runningAttempt = await db.query<{ id: string }>(
        `SELECT id
           FROM run_attempts
          WHERE space_id = $1
            AND run_id = $2
            AND status = 'running'
          ORDER BY attempt_number DESC
          LIMIT 1
          FOR UPDATE`,
        [input.space_id, input.run_id],
      );
      if (!runningAttempt.rows[0]) {
        return {
          status: "run_not_running",
          dependency_statuses: lockedDependencies.rows,
          current_status: "running_attempt_missing",
        };
      }

      const waitingState = sanitizeEvidenceJson({
        status: "waiting",
        // This wait, as distinct from the Run's earlier and later ones: a resume
        // read for one round never wakes the next (`requeueWaitingDependencyRun`).
        round_id: randomUUID(),
        scope: input.scope,
        reason: input.reason,
        resume_instruction: input.resume_instruction,
        depends_on_run_ids: dependsOnRunIds,
      });
      const updated = await db.query<{ id: string }>(
        `WITH parked AS (
           UPDATE runs
              SET status = 'waiting_for_dependency',
                  -- What earlier resumes handed this Run outlives each wait:
                  -- its next resume names those results instead of resending them.
                  output_json = jsonb_set(
                    COALESCE(output_json, '{}'::jsonb),
                    '{waiting_for_results}',
                    $3::jsonb || CASE
                      WHEN jsonb_typeof(output_json->'waiting_for_results'->'delivered_run_ids') = 'array'
                        THEN jsonb_build_object('delivered_run_ids', output_json->'waiting_for_results'->'delivered_run_ids')
                      ELSE '{}'::jsonb END,
                    true
                  ),
                  updated_at = $4
            WHERE space_id = $1 AND id = $2 AND status = 'running'
            RETURNING id, space_id
         ), parked_attempt AS (
           UPDATE run_attempts attempt
              SET status = 'waiting_for_dependency',
                  last_activity_at = $4,
                  updated_at = $4
             FROM parked
            WHERE attempt.space_id = parked.space_id
              AND attempt.run_id = parked.id
              AND attempt.status = 'running'
              AND attempt.attempt_number = (
                SELECT max(candidate.attempt_number)
                  FROM run_attempts candidate
                 WHERE candidate.space_id = parked.space_id
                   AND candidate.run_id = parked.id
              )
            RETURNING attempt.id
         )
         SELECT id FROM parked`,
        [input.space_id, input.run_id, JSON.stringify(waitingState), input.paused_at],
      );
      if (!updated.rows[0]) {
        return { status: "run_not_running", dependency_statuses: lockedDependencies.rows };
      }
      return { status: "waiting", dependency_statuses: lockedDependencies.rows };
    });
  }

  /**
   * A parked Host-thread Run resumes the ACP session it parked in. Its
   * `host_thread.runtime_session_id` was written at creation; once an attempt
   * has started a session, the next attempt must ask for that one, or the CLI
   * binding sees a mismatch and starts yet another session. The record of the
   * launch that reported it (`launch_id`, that launch's nonce) is copied with
   * it (`runtime_session_launch`: its `run_attempts.launch_isolation_json` and
   * attempt id) while that attempt still carries the nonce — the Run's own
   * evidence of which directory and channel the session is in, kept when a
   * relaunch of the same attempt rewrites the attempt's record. A session the
   * thread's pointer does not name yet is resumed with network only on it
   * (`networkedResumeVerdict`, ADR 0036 §11–§13); with no reporting nonce, or
   * one no attempt of this Run carries now, it is recorded as unknown (null).
   */
  async recordParkedHostThreadSession(input: {
    run_id: string;
    space_id: string;
    vendor_session_id: string;
    launch_id?: string | null;
  }): Promise<void> {
    // Serialized with a reset of this Agent's state on the Host (ADR 0036 §16): the park and its retirement judgement
    // are one transaction under the reset's advisory lock (`agentHostResetLockKey`), taken shared before any row. The
    // reset admission holds it exclusively from before its scan of parked sessions until its intent commits, so a park
    // either commits wholly before that scan (and the reset retires it as it retires what it sees) or runs wholly after
    // the intent is visible (and the generation below retires it). Without the lock, a park between the scan and the
    // commit saw neither. Keys: the thread's Host (what the reset matches threads by) and the reporting launch's
    // recorded Host (what the generation is read on), locked in a stable order. Then the Run row, then the thread row —
    // the order thread settlement takes them (`settleRunOutcome`).
    await withQueryableTransaction(this.db, async (tx) => {
      const fences = await tx.query<{ key_host: string; agent_id: string }>(
        `SELECT DISTINCT host.id AS key_host, r.agent_id
           FROM runs r
           JOIN host_threads thread ON thread.id = r.host_task_thread_id
           CROSS JOIN LATERAL (VALUES
             (COALESCE(thread.execution_host_id, (SELECT wl.execution_host_id FROM workspace_locations wl WHERE wl.id = thread.workspace_location_id))),
             ((SELECT attempt.launch_isolation_json->>'host_id' FROM run_attempts attempt
                WHERE attempt.space_id = r.space_id AND attempt.run_id = r.id AND attempt.launch_id = $3::varchar))) AS host(id)
          WHERE r.space_id = $1 AND r.id = $2 AND r.agent_id IS NOT NULL AND host.id IS NOT NULL`,
        [input.space_id, input.run_id, input.launch_id ?? null],
      );
      for (const key of fences.rows.map((row) => agentHostResetLockKey(row.key_host, row.agent_id)).sort()) {
        await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))", [key]);
      }
      await tx.query(
        `UPDATE runs
            SET model_override_json = jsonb_set(
                  jsonb_set(model_override_json, '{host_thread,runtime_session_id}', to_jsonb($3::text)),
                  '{host_thread,runtime_session_launch}',
                  COALESCE((SELECT attempt.launch_isolation_json || jsonb_build_object('attempt_id', attempt.id)
                              FROM run_attempts attempt
                             WHERE attempt.space_id = $1 AND attempt.run_id = $2 AND attempt.launch_id = $4::varchar
                               AND jsonb_typeof(attempt.launch_isolation_json) = 'object'), 'null'::jsonb)),
                updated_at = now()
          WHERE space_id = $1 AND id = $2
            AND host_task_thread_id IS NOT NULL
            AND jsonb_typeof(model_override_json->'host_thread') = 'object'
            AND status IN ('waiting_for_dependency', 'waiting_for_review')`,
        [input.space_id, input.run_id, input.vendor_session_id, input.launch_id ?? null],
      );
      // A park reported after a reset of this Agent's state on the launch's Host (the Run waited for review, which the
      // reset admits, while its launch was still reporting): the session is in a profile the reset archived. Its frozen
      // record already refuses the resume (`networkedResumeVerdict`, ADR 0036 §15); it is also retired on its thread, as
      // the reset retires what it saw, so ambient import and every later judgement treat it as the Agent's retired
      // session. A park with no trusted record (no nonce, or one no attempt carries) is never resumed with network
      // either; it is retired when any reset of the Agent on the thread's Host was admitted at or after the Run was
      // created — no evidence places its launch after that reset.
      await tx.query(
        `UPDATE host_threads thread
            SET retired_vendor_session_ids = thread.retired_vendor_session_ids || to_jsonb($3::text), updated_at = now()
           FROM runs r
          WHERE r.space_id = $1 AND r.id = $2 AND thread.id = r.host_task_thread_id
            AND r.model_override_json #>> '{host_thread,runtime_session_id}' = $3::text
            AND NOT thread.retired_vendor_session_ids ? $3::text
            AND (${launchRecordResetSql("(r.model_override_json #> '{host_thread,runtime_session_launch}')", "r.agent_id",
              "(SELECT la.created_at FROM run_attempts la WHERE la.id = r.model_override_json #>> '{host_thread,runtime_session_launch,attempt_id}')")}
              OR (jsonb_typeof(r.model_override_json #> '{host_thread,runtime_session_launch}') IS DISTINCT FROM 'object'
                AND EXISTS (SELECT 1 FROM host_command_intents reset_intent
                             WHERE reset_intent.kind = 'agent_host_state_reset' AND reset_intent.agent_id = r.agent_id
                               AND reset_intent.created_at >= r.created_at
                               AND reset_intent.host_id = COALESCE(thread.execution_host_id, (
                                     SELECT wl.execution_host_id FROM workspace_locations wl WHERE wl.id = thread.workspace_location_id)))))`,
        [input.space_id, input.run_id, input.vendor_session_id],
      );
    });
  }

  async requeueWaitingDependencyRun(input: {
    run_id: string;
    space_id: string;
    prompt: string;
    resumed_at: string;
    /** Replaces the Run's override when admission rebuilt its dispatch (a session rotation). */
    model_override_json?: Record<string, unknown> | null;
    /** Every dependency result this Run has now been handed, kept across its next waits. */
    delivered_run_ids?: string[];
    /**
     * The wait this resume was decided for. When given, the Run resumes only
     * while it still parks on exactly that round (same `round_id`, same
     * dependencies): a resume read from a stale snapshot never wakes the
     * Run's next wait with the previous round's results.
     */
    expected_wait?: { round_id: string | null; depends_on_run_ids: string[] };
  }): Promise<RunRecord | null> {
    const resumeJson = sanitizeEvidenceJson({
      waiting_for_results_resume: {
        resumed_at: input.resumed_at,
      },
    });
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
       UPDATE runs
          SET status = 'queued',
              prompt = $3,
              model_override_json = COALESCE($6::jsonb, model_override_json),
              output_json = jsonb_set(
                COALESCE(output_json, '{}'::jsonb),
                '{waiting_for_results}',
                COALESCE(output_json->'waiting_for_results', '{}'::jsonb)
                  || jsonb_build_object('status', 'resumed')
                  || CASE WHEN $7::jsonb IS NULL THEN '{}'::jsonb
                          ELSE jsonb_build_object('delivered_run_ids', $7::jsonb) END,
                true
              ) || $4::jsonb,
              error_json = COALESCE(error_json, '{}'::jsonb),
              error_message = NULL,
              updated_at = $5
        WHERE space_id = $1
          AND id = $2
          AND status = 'waiting_for_dependency'
          AND ($8::jsonb IS NULL OR (
                output_json->'waiting_for_results'->>'status' = 'waiting'
            AND output_json->'waiting_for_results'->'depends_on_run_ids' = $8::jsonb->'depends_on_run_ids'
            AND (output_json->'waiting_for_results'->>'round_id') IS NOT DISTINCT FROM ($8::jsonb->>'round_id')))
          AND NOT EXISTS (
            SELECT 1
              FROM run_execution_locks execution_lock
             WHERE execution_lock.run_id = runs.id
          )
        RETURNING id, space_id, agent_id, agent_version_id, run_type, status, mode,
                  prompt, instruction, project_folder_id, session_id, project_id,
                  parent_run_id, root_run_id, run_group_id, delegation_id,
                  runtime_key, model_provider_id,
                  required_sandbox_level, trigger_origin, instructed_by_user_id,
                  instructed_by_agent_id, error_message, output_json, error_json,
                  started_at, ended_at
       ), resumed_attempt AS (
         UPDATE run_attempts attempt
            SET status = 'queued',
                error_code = NULL,
                last_activity_at = $5,
                updated_at = $5
           FROM updated
          WHERE attempt.space_id = updated.space_id
            AND attempt.run_id = updated.id
            AND attempt.status = 'waiting_for_dependency'
            AND attempt.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = updated.space_id
                 AND candidate.run_id = updated.id
            )
       )
       SELECT * FROM updated`,
      [
        input.space_id,
        input.run_id,
        input.prompt,
        JSON.stringify(resumeJson),
        input.resumed_at,
        input.model_override_json ? JSON.stringify(input.model_override_json) : null,
        input.delivered_run_ids ? JSON.stringify(input.delivered_run_ids) : null,
        input.expected_wait ? JSON.stringify(input.expected_wait) : null,
      ],
    );
    return result.rows[0] ?? null;
  }

  async listWaitingDependencyRunsForRun(input: {
    space_id: string;
    run_group_id: string;
    dependency_run_id: string;
  }): Promise<RunRecord[]> {
    const result = await this.db.query<RunRecord>(
      `SELECT r.id, r.space_id, r.agent_id, r.agent_version_id,
              a.name AS agent_name,
              r.runtime_profile_id,
              av.system_prompt AS system_prompt,
              r.run_type, r.status, r.mode, r.prompt,
              r.instruction, r.project_folder_id, r.workspace_location_id, r.trust_mode, r.session_id, r.parent_run_id,
              r.root_run_id, r.run_group_id, r.delegation_id,
              r.project_id, r.scheduled_at, r.runtime_key, r.capability_id,
              r.capabilities_json, r.model_provider_id, r.model_override_json, r.required_sandbox_level,
              r.runtime_profile_snapshot_json,
              COALESCE(r.runtime_profile_snapshot_json->'runtime_config_json', '{}'::jsonb) AS runtime_config_json,
              r.trigger_origin, r.instructed_by_user_id, r.instructed_by_agent_id, r.error_message,
              r.error_json, r.output_json, r.started_at,
              r.ended_at, r.created_at, r.updated_at, r.visibility
         FROM runs r
         LEFT JOIN agent_versions av
           ON av.id = r.agent_version_id
          AND av.space_id = r.space_id
          AND av.agent_id = r.agent_id
         LEFT JOIN agents a
           ON a.id = r.agent_id
          AND a.space_id = r.space_id
        WHERE r.space_id = $1
          AND r.run_group_id = $2
          AND r.status = 'waiting_for_dependency'
          AND r.output_json->'waiting_for_results'->'depends_on_run_ids' ? $3::text
        ORDER BY r.updated_at ASC, r.id ASC`,
      [input.space_id, input.run_group_id, input.dependency_run_id],
    );
    return result.rows;
  }

  async grantRunApprovalAndRequeue(input: {
    run_id: string;
    space_id: string;
    granted_by_user_id: string;
    granted_at: string;
  }): Promise<RunRecord | null> {
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
       UPDATE runs
          SET status = 'queued',
              permission_snapshot_json = jsonb_set(
                COALESCE(permission_snapshot_json, '{}'),
                '{policy_grants}',
                COALESCE(permission_snapshot_json->'policy_grants', '[]') ||
                  jsonb_build_array(jsonb_build_object(
                    'approval_code', error_json->>'error_code',
                    'risk_level', error_json->>'risk_level',
                    'granted_by_user_id', $3::text,
                    'granted_at', $4::text
                  ))
              ),
              error_json = NULL,
              error_message = NULL,
              updated_at = $4::timestamptz
        WHERE space_id = $1
          AND id = $2
          AND status = 'waiting_for_review'
          -- The pause is written while its executor still owns the Run. A job
          -- queued before that lock goes would find it, end as a duplicate,
          -- and leave the Run queued with nothing left to run it.
          AND NOT EXISTS (
            SELECT 1 FROM run_execution_locks execution_lock
             WHERE execution_lock.run_id = runs.id
          )
        RETURNING id, space_id, agent_id, agent_version_id, run_type, status, mode,
                  prompt, instruction, project_folder_id, session_id, project_id,
                  parent_run_id, root_run_id, run_group_id, delegation_id,
                  runtime_key, model_provider_id, permission_snapshot_json,
                  required_sandbox_level, trigger_origin, instructed_by_user_id,
                  instructed_by_agent_id, error_message, started_at, ended_at
       ), updated_attempt AS (
         UPDATE run_attempts a
            SET status = 'queued',
                error_json = COALESCE(a.error_json, '{}'::jsonb) || jsonb_build_object(
                  'approval_granted_by_user_id', $3::text,
                  'approval_granted_at', $4::text
                ),
                updated_at = $4::timestamptz
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.status = 'waiting_for_review'
            AND a.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id
            )
       )
       SELECT * FROM updated`,
      [input.space_id, input.run_id, input.granted_by_user_id, input.granted_at],
    );
    return result.rows[0] ?? null;
  }

  async requeueApprovedAuthorizationRequest(input: {
    run_id: string;
    space_id: string;
    authorization_request_id: string;
    resumed_at: string;
  }): Promise<RunRecord | null> {
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'queued',
                error_json = NULL,
                error_message = NULL,
                updated_at = $4
          WHERE id = $1
            AND space_id = $2
            AND status = 'waiting_for_review'
            AND error_json->>'authorization_request_id' = $3
            AND NOT EXISTS (
              SELECT 1 FROM run_execution_locks execution_lock
               WHERE execution_lock.run_id = runs.id
            )
            AND EXISTS (
              SELECT 1 FROM authorization_requests authorization_request
               WHERE authorization_request.id = $3
                 AND authorization_request.space_id = $2
                 AND authorization_request.run_id = $1
                 AND authorization_request.status = 'approved'
            )
          RETURNING *
       ), updated_attempt AS (
         UPDATE run_attempts attempt
            SET status = 'queued',
                error_code = NULL,
                error_json = COALESCE(attempt.error_json, '{}'::jsonb)
                  || jsonb_build_object(
                    'authorization_request_id', $3::text,
                    'authorization_resumed_at', $4::text
                  ),
                updated_at = $4
           FROM updated
          WHERE attempt.run_id = updated.id
            AND attempt.space_id = updated.space_id
            AND attempt.status = 'waiting_for_review'
            AND attempt.attempt_number = (
              SELECT max(candidate.attempt_number)
                FROM run_attempts candidate
               WHERE candidate.space_id = updated.space_id AND candidate.run_id = updated.id
            )
       )
       SELECT * FROM updated`,
      [
        input.run_id,
        input.space_id,
        input.authorization_request_id,
        input.resumed_at,
      ],
    );
    return result.rows[0] ?? null;
  }

  async resumeRunAfterSupervisorReview(input: {
    run_id: string;
    space_id: string;
    resumed_by_user_id: string;
    resumed_at: string;
  }): Promise<RunRecord | null> {
    const attemptId = randomUUID();
    const result = await this.db.query<RunRecord>(
      `WITH updated AS (
         UPDATE runs
            SET status = 'queued',
                error_json = NULL,
                error_message = NULL,
                updated_at = $4::timestamptz
          WHERE space_id = $1
            AND id = $2
            AND status = 'waiting_for_review'
            AND COALESCE(error_json->>'supervisor_review', 'false') = 'true'
          RETURNING id, space_id, agent_id, agent_version_id, run_type, status,
                    mode, prompt, instruction, project_folder_id, session_id, project_id,
                    parent_run_id, root_run_id, run_group_id, delegation_id,
                    runtime_key, model_provider_id, required_sandbox_level,
                    trigger_origin, instructed_by_user_id, instructed_by_agent_id,
                    error_message, error_json, started_at, ended_at,
                    owner_user_id, visibility, access_level,
                    contract_snapshot_json, workflow_version_id
       ), released_attempt AS (
         -- The review is over; the held attempt returns to the terminal
         -- outcome it had, so only the new attempt is open on this Run.
         UPDATE run_attempts a
            SET status = COALESCE(a.error_json->>'held_from_status', 'failed'),
                updated_at = $4::timestamptz
           FROM updated u
          WHERE a.space_id = u.space_id
            AND a.run_id = u.id
            AND a.status = 'waiting_for_review'
       ), inserted_attempt AS (
         INSERT INTO run_attempts (
           id, space_id, run_id, attempt_number, status,
           error_json, created_at, updated_at
         )
         SELECT $5, u.space_id, u.id,
                COALESCE((SELECT max(candidate.attempt_number)
                            FROM run_attempts candidate
                           WHERE candidate.space_id = u.space_id AND candidate.run_id = u.id), 0) + 1,
                'queued',
                jsonb_build_object(
                  'error_code', 'supervisor_review_resumed',
                  'resumed_by_user_id', $3::text,
                  'resumed_at', $4::timestamptz
                ),
                $4::timestamptz, $4::timestamptz
           FROM updated u
       )
       SELECT * FROM updated`,
      [input.space_id, input.run_id, input.resumed_by_user_id, input.resumed_at, attemptId],
    );
    return result.rows[0] ?? null;
  }

  async markRunDegraded(input: {
    run_id: string;
    space_id: string;
    completed_at: string;
    error_code: string;
    error_message: string;
    diagnostics?: unknown;
  }): Promise<RunRecord | null> {
    const errorJson = sanitizeErrorJson({
      error_code: input.error_code,
      error_text: input.error_message,
      ...(input.diagnostics ? { diagnostics: input.diagnostics } : {}),
    });
    return withQueryableTransaction(this.db, async (db) => {
    const result = await db.query<RunRecord>(
      `UPDATE runs
          SET status = 'degraded',
              error_json = COALESCE(error_json, '{}'::jsonb) || $3::jsonb,
              updated_at = $4,
              error_message = $5
        WHERE space_id = $1
          AND id = $2
          AND status = 'succeeded'
        RETURNING id, space_id, agent_id, agent_version_id, run_type, status, mode,
                  prompt, instruction, project_folder_id, session_id, project_id,
                  parent_run_id, root_run_id, run_group_id, delegation_id,
                  runtime_key, model_provider_id,
                  required_sandbox_level, trigger_origin, instructed_by_user_id,
                  instructed_by_agent_id, error_message, started_at, ended_at`,
      [
        input.space_id,
        input.run_id,
        JSON.stringify(errorJson),
        input.completed_at,
        redactEvidenceText(input.error_message),
      ],
    );
    return result.rows[0] ?? null;
    });
  }

  /**
   * Appends one Run event. Returns null only for an event of an attempt a
   * retry has superseded (`input.attempt_number`), which is dropped.
   */
  /** A command-authorized live Message on the currently executing attempt.
   * Ordinary Messages cannot replace a Run's immutable triggering Message. */
  async isPendingLiveInputMessage(spaceId: string, runId: string, messageId: string, userId: string): Promise<boolean> {
    const result = await this.db.query<{ allowed: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM run_events event
         JOIN runs run ON run.id=event.run_id AND run.space_id=event.space_id
         JOIN invocation_snapshots snapshot
           ON snapshot.delivery_id=event.metadata_json->>'binding_id'
          AND snapshot.invocation_id=event.run_id AND snapshot.space_id=event.space_id
         JOIN actors actor ON actor.id=event.actor_id AND actor.space_id=event.space_id
         WHERE event.space_id=$1 AND event.run_id=$2 AND actor.user_id=$4 AND actor.actor_type='user' AND actor.status='active'
           AND event.event_type='action_invoked' AND event.status='pending' AND event.metadata_json->>'action_name'='run.live_input'
           AND event.metadata_json->>'message_id'=$3 AND run.status='running'
           AND event.attempt_number IS NOT DISTINCT FROM
             (SELECT MAX(attempt_number) FROM run_attempts WHERE space_id=$1 AND run_id=$2)
           AND NOT EXISTS (
             SELECT 1 FROM run_events settled WHERE settled.space_id=event.space_id AND settled.run_id=event.run_id
               AND settled.event_type='action_completed' AND settled.metadata_json->>'action_name'='run.live_input'
               AND settled.metadata_json->>'message_id'=$3 AND settled.event_index>event.event_index
           )
       ) AS allowed`, [spaceId, runId, messageId, userId],
    );
    return result.rows[0]?.allowed === true;
  }

  async appendRunEvent(input: RunEventInput): Promise<RunEventRecord | null> {
    // Two writers append to one Run at once — the runtime event sink and a
    // tool call's own connection — and MAX()+1 computed on two connections
    // collides on `uq_run_events_space_run_event_index`, dropping one event.
    // Serialize the index allocation per Run; inside a caller's transaction
    // the lock is simply held to its commit.
    return withQueryableTransaction(this.db, async (db) => {
    await db.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('run_events:' || $1::text, 0))`,
      [input.run_id],
    );
    // $1/$2 appear both as inserted values (deduced as the varchar column
    // type) and in the scalar subquery comparison (deduced as text via the
    // text equality operator). Without the explicit ::varchar casts PostgreSQL
    // fails with "inconsistent types deduced for parameter".
    const result = await db.query<RunEventRecord>(
      `INSERT INTO run_events (
          id, space_id, run_id, attempt_number, event_index, step_id, actor_id, event_type,
          status, summary, error_code, error_message, project_folder_id,
          artifact_id, proposal_id, data_exposure_level,
          trust_level, metadata_json, created_at
       )
       SELECT $3, $1, $2,
              current_attempt.attempt_number,
              (SELECT COALESCE(MAX(event_index) + 1, 0)
                 FROM run_events
                WHERE space_id = $1::varchar AND run_id = $2::varchar),
              $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
              $16::jsonb, $17
         FROM (SELECT MAX(attempt_number) AS attempt_number
                 FROM run_attempts
                WHERE space_id = $1::varchar AND run_id = $2::varchar) current_attempt
        -- An event an attempt produced is that attempt's: once a retry has
        -- superseded it, its late writes are dropped rather than landing in
        -- the newer attempt's turn. Run-level events name no attempt.
        WHERE $18::int IS NULL OR current_attempt.attempt_number = $18::int
       ON CONFLICT (space_id, run_id)
         WHERE event_type = 'chat_completed'
       DO NOTHING
       RETURNING id, space_id, run_id, event_index, event_type, status`,
      [
        input.space_id,
        input.run_id,
        randomUUID(),
        input.step_id ?? null,
        input.actor_id ?? null,
        input.event_type,
        input.status,
        redactEvidenceText(input.summary),
        input.error_code ?? null,
        redactEvidenceText(input.error_message),
        input.project_folder_id ?? null,
        input.artifact_id ?? null,
        input.proposal_id ?? null,
        input.data_exposure_level ?? null,
        input.trust_level ?? null,
        JSON.stringify(sanitizeEvidenceJson(input.metadata_json ?? {})),
        new Date().toISOString(),
        input.attempt_number ?? null,
      ],
    );
    const row = result.rows[0];
    if (row) return row;
    if (input.event_type === "chat_completed") {
      const existing = await db.query<RunEventRecord>(
        `SELECT id, space_id, run_id, event_index, event_type, status
           FROM run_events
          WHERE space_id = $1
            AND run_id = $2
            AND event_type = 'chat_completed'
          LIMIT 1`,
        [input.space_id, input.run_id],
      );
      if (existing.rows[0]) return existing.rows[0];
    }
    // A superseded attempt's event, dropped by the guard above.
    if (input.attempt_number != null) return null;
    throw new Error("RunEvent append returned no row");
    });
  }

  async createRunStep(input: RunStepInput): Promise<RunStepRecord> {
    // Same ::varchar casts as appendRunEvent — see the comment there.
    const result = await this.db.query<RunStepRecord>(
      `INSERT INTO run_steps (
          id, space_id, run_id, attempt_number, parent_step_id, actor_id, step_index,
          step_type, status, title, project_folder_id, session_id, task_id,
          artifact_id, proposal_id, started_at, ended_at,
          input_summary, output_summary, error_type, error_message,
          metadata_json, created_at, updated_at
       )
       VALUES ($3, $1, $2,
               (SELECT MAX(attempt_number)
                  FROM run_attempts
                 WHERE space_id = $1::varchar AND run_id = $2::varchar),
               $4, $5,
               (SELECT COALESCE(MAX(step_index) + 1, 0)
                  FROM run_steps
                 WHERE space_id = $1::varchar AND run_id = $2::varchar),
               $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
               $17, $18, $19, $20::jsonb, $21, $21)
       RETURNING id, space_id, run_id, step_index, step_type, status`,
      [
        input.space_id,
        input.run_id,
        randomUUID(),
        input.parent_step_id ?? null,
        input.actor_id,
        input.step_type,
        input.status,
        input.title ?? null,
        input.project_folder_id ?? null,
        input.session_id ?? null,
        input.task_id ?? null,
        input.artifact_id ?? null,
        input.proposal_id ?? null,
        input.started_at ?? null,
        input.ended_at ?? null,
        redactEvidenceText(input.input_summary),
        redactEvidenceText(input.output_summary),
        input.error_type ?? null,
        redactEvidenceText(input.error_message),
        JSON.stringify(sanitizeEvidenceJson(input.metadata_json ?? {})),
        new Date().toISOString(),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("RunStep insert returned no row");
    return row;
  }

  async updateRunStepStatus(input: {
    step_id: string;
    run_id: string;
    space_id: string;
    status: "succeeded" | "failed" | "skipped" | "cancelled" | "waiting_for_dependency";
    ended_at: string;
    output_summary?: string | null;
    error_type?: string | null;
    error_message?: string | null;
  }): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE run_steps
          SET status = $4,
              ended_at = $5,
              output_summary = COALESCE($6, output_summary),
              error_type = COALESCE($7, error_type),
              error_message = COALESCE($8, error_message),
              updated_at = $5
        WHERE id = $1 AND run_id = $2 AND space_id = $3`,
      [
        input.step_id,
        input.run_id,
        input.space_id,
        input.status,
        input.ended_at,
        redactEvidenceText(input.output_summary),
        input.error_type ?? null,
        redactEvidenceText(input.error_message),
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async tryAcquireExecutionLock(input: {
    run_id: string;
    worker_id: string;
    job_id?: string | null;
  }): Promise<boolean> {
    return withQueryableTransaction(this.db, async db => {
      const current = (await db.query<{ status: string }>("SELECT status FROM runs WHERE id=$1 FOR NO KEY UPDATE", [input.run_id])).rows[0];
      // A fetched Job can outlive the Run state read before this claim. A
      // parked or terminal Run may no longer acquire execution for that Job.
      if (!current || (input.job_id && !["queued", "running", "cancelling"].includes(current.status))) return false;
      const result = await db.query(
        `INSERT INTO run_execution_locks (run_id, locked_at, worker_id, job_id)
         SELECT $1::varchar, $2::timestamptz, $3::varchar, $4::varchar
          WHERE NOT EXISTS (SELECT 1 FROM jobs WHERE id=$4::varchar AND job_type='agent_run'
                              AND payload_json ? '${SUPERSEDED_AGENT_RUN_JOB}')
         ON CONFLICT (run_id) DO NOTHING`,
        [input.run_id, new Date().toISOString(), input.worker_id, input.job_id ?? null],
      );
      return (result.rowCount ?? 0) === 1;
    });
  }

  async releaseExecutionLock(runId: string, workerId?: string): Promise<void> {
    await this.db.query("DELETE FROM run_execution_locks WHERE run_id = $1 AND ($2::text IS NULL OR worker_id = $2)", [runId, workerId ?? null]);
  }
}

function normalizeRunCapabilitiesJson(value: unknown[] | null | undefined): string[] {
  if (value === undefined || value === null) return [];
  const result = value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter((item) => item.length > 0);
  if (result.length !== value.length) {
    throw new RunCreateValidationError("capabilities_json must contain non-empty strings");
  }
  return [...new Set(result)];
}

function scenarioToolAllowanceFromSnapshot(value: unknown): string[] | undefined {
  const snapshot = recordValue(value);
  if (!Object.hasOwn(snapshot, "scenario_tool_allowance")) return undefined;
  const allowance = snapshot.scenario_tool_allowance;
  // Once the snapshot says this Run is scenario-bound, malformed metadata
  // fails closed. It must never fall back to an AgentVersion's broader grants.
  if (!Array.isArray(allowance)) return [];
  const normalized = allowance.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  return normalized.length === allowance.length ? [...new Set(normalized)] : [];
}

/** Only the new reading-owned contracts need the extra private-input read gate. */
function isReadingMethodRun(run:{contract_snapshot_json?:unknown}):boolean{const input=(run.contract_snapshot_json as {workflow_input_json?:{reading_method?:unknown;reading_method_trial?:unknown;reading_method_generation?:unknown}}|null)?.workflow_input_json;return !!(input?.reading_method||input?.reading_method_trial||input?.reading_method_generation);}

/**
 * A monitoring comparison batch Run, focused (`project_research.stage_key`
 * `monitor_compare`) or standing (`project_research_standing`). Its prompt
 * carries the frozen baseline Note and the screened material, and its output is
 * an internal staged result: the comparison's own publication path (the focused
 * final merge, or the standing batch settlement) rechecks the frozen baseline
 * and each Source item's policy before anything reaches a reader.
 */
export function isMonitoringComparisonRun(run: { contract_snapshot_json?: unknown }): boolean {
  const workflow = recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
  if (Object.hasOwn(workflow, "project_research_standing")) return true;
  return recordValue(workflow.project_research).stage_key === "monitor_compare";
}

/**
 * A generic Run read (detail, I/O, list, trace, turn stream, attempts,
 * finalization) keeps a comparison batch Run's status, timing and usage but
 * never its body, for every viewer and at every status: only the comparison's
 * publication releases what it produced. Internal readers query `runs` directly.
 */
export function domainRunAccessLevel(run: { contract_snapshot_json?: unknown }, level: ContentAccessLevel): ContentAccessLevel {
  return isMonitoringComparisonRun(run) ? "summary" : level;
}

/** Whether `domainRunReadable` has a gate beyond the Run/Room SQL for this Run. */
function domainRunGated(run:{contract_snapshot_json?:unknown;capability_id?:string|null}):boolean{
 const workflow=recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
 return isReadingMethodRun(run)||!!workflow.project_reading_theme||Object.hasOwn(workflow,'plugin_note_draft')||run.capability_id==='plugin_note_draft';
}

/** Domain-derived private text keeps its current dependency gate on generic
 * Run reads as well; the ordinary Run/Room SQL gate remains the first layer. */
async function domainRunReadable(db:Queryable,run:RunRecord,userId:string):Promise<boolean>{
 if(isReadingMethodRun(run)&&!await (await import('../prompts/reading/dispatch.js')).readingRunReadable(db,run,userId))return false;
 const workflow=recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
 if(workflow.project_reading_theme)return (await import('../informationDigest/index.js')).themeRunReadable(db,run,userId);
 // A plugin Note draft: its starter alone, while they still read its Project and every pinned input.
 if(Object.hasOwn(workflow,'plugin_note_draft')||run.capability_id==='plugin_note_draft')return (await import('../plugins/noteDraftPort.js')).draftRunReadable(db,run,userId);
 return true;
}

/**
 * The ModelProviders a Run's domain gate judges its egress by (`domainRunReadable`: a reading method, generation, trial
 * or deep read Run's `assertReadingRunEgress`): the Provider the Run is bound to and the API Provider its generation or
 * trial froze. None for a Run without a domain gate. A caller that commits on that judgement holds them first
 * (`holdProviderRoutes`).
 */
export function domainRunProviders(run: { contract_snapshot_json?: unknown; capability_id?: string | null; model_provider_id?: string | null }): string[] {
  if (!isReadingMethodRun(run)) return [];
  const input = recordValue(recordValue(run.contract_snapshot_json).workflow_input_json);
  const frozen = [recordValue(input.reading_method_generation).provider, recordValue(input.reading_method_trial).provider]
    .map(provider => recordValue(provider).id);
  return [run.model_provider_id, ...frozen].filter((id): id is string => typeof id === "string" && !!id);
}

/**
 * A Run's level for a reader past its domain: null when its domain's gate refuses it (`domainRunReadable`),
 * otherwise `level` as its domain serves it (`domainRunAccessLevel`). The level its own read gate gives is the
 * caller's (`getVisibleRun`'s decision, `contentAccessLevelSql`); the model channel judges a Run it pinned by this.
 */
export async function domainRunLevel(db: Queryable, run: RunRecord, userId: string, level: ContentAccessLevel): Promise<ContentAccessLevel | null> {
  if (domainRunGated(run) && !await domainRunReadable(db, run, userId)) return null;
  return domainRunAccessLevel(run, level);
}

/** The private Gmail check a Run was started for (ADR 0033 §6), from its frozen contract snapshot. */
function gmailPrivateCheckIdOf(contractSnapshot: unknown): string | null {
  const input = contractSnapshot && typeof contractSnapshot === "object" && !Array.isArray(contractSnapshot)
    ? (contractSnapshot as { workflow_input_json?: { gmail_private_check?: { check_id?: unknown } } }).workflow_input_json
    : undefined;
  const checkId = input?.gmail_private_check?.check_id;
  return typeof checkId === "string" ? checkId : null;
}
