import { listRunProposalSummaries } from "../src/modules/proposals/runSummaries.js";
import { settleRunBehindJob } from "../src/modules/runs/jobSettlement.js";
import { interruptedUsage, usageCheckpointSink } from "../src/modules/runs/interruptedUsage.js";
import { interruptedSession, sessionCheckpointSink } from "../src/modules/runs/sessionCheckpoint.js";
import { hostThreadDispatchInputs } from "../src/modules/hosts/threadDispatchInputs.js";
import { beforeEach, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgVerificationRepository } from "../src/modules/runs/verification/repository.js";
import { PgRunSupervisor, type RunSupervisorPort } from "../src/modules/runs/supervisor.js";
import { NonTerminalRunError, PostRunFinalizationService } from "../src/modules/runs/finalizationService.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { PgUsageRepository } from "../src/modules/usage/repository.js";
import { normalizeUsageObservation } from "../src/modules/usage/normalizer.js";
import { EvolutionSignalEmitter } from "../src/modules/evolution/signalEmitters.js";
import { insertProposalRow } from "../src/modules/proposals/reviewPackets.js";
import { seedServerHost } from "./support/domainSeeds.js";
import { settleTasksForRun } from "../src/modules/projectWork/settlement.js";
import { RunOrchestrationService } from "../src/modules/runs/orchestrationService.js";
import { HostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { RUN_CANCELLATION_RECONCILE_JOB } from "../src/modules/jobs/agentRunGeneration.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { RunRecoveryService, resumeUnsettledRuns } from "../src/modules/runs/recovery.js";
import { RunMaterializationService } from "../src/modules/runs/materializationService.js";
import { EXECUTION_CONTROLLER_LOST } from "../src/modules/runs/retryPolicy.js";

const SPACE = "81111111-1111-4111-8111-111111111111";
const PROJECT = "81111111-1111-4111-8111-111111111112";
const PROJECT_FOLDER = "81111111-1111-4111-8111-111111111113";
const USER = "82222222-2222-4222-8222-222222222222";
const AGENT = "83333333-3333-4333-8333-333333333333";
const VERSION = "84444444-4444-4444-8444-444444444444";
const PROFILE = "85555555-5555-4555-8555-555555555555";
const FALLBACK_PROFILE = "86666666-6666-4666-8666-666666666666";
const PROVIDER = "87777777-7777-4777-8777-777777777777";
const CREDENTIAL = "88888888-8888-4888-8888-888888888888";
const PROVIDER_CREDENTIAL = "89999999-9999-4999-8999-999999999999";
const PROVIDER_GRANT = "8aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SERVER_HOST = "80000000-0000-4000-8000-000000000001";


const db = useTestDatabase(import.meta.filename, { max: 4 });

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  await seedServerHost(db.pool, {
    id: SERVER_HOST,
    installations: {
      opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }],
    },
  });
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Supervisor Test User', 'active', $2, $2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [USER, now],
  );
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Supervisor Test Space', 'team', $2, $3, $3)`,
    [SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ('86666666-6666-4666-8666-666666666666', $1, $2, 'owner', 'active', $3, $3)`,
    [SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
     VALUES ($1, $2, $3, 'Supervisor Test Project', 'active', $4, $4)`,
    [PROJECT, SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO project_folders (
       id, space_id, project_id, created_by_user_id, name, status,
       kind, is_primary, protected, system_managed, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 'Supervisor Test Folder', 'active', 'code', true, false, false, $5, $5)`,
    [PROJECT_FOLDER, SPACE, PROJECT, USER, now],
  );
  await db.pool.query(
    `INSERT INTO agents (id, space_id, owner_user_id, name, status, current_version_id,
                         created_at, updated_at, visibility)
     VALUES ($1, $2, $3, 'Supervisor Test Agent', 'active', NULL, $4, $4, 'space_shared')`,
    [AGENT, SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO agent_versions (
       id,
       agent_id,
       space_id,
       version_label,
       system_prompt,
       context_policy_json,
       memory_policy_json,
       capabilities_json,
       tool_permissions_json,
       created_at
     ) VALUES (
       $1,
       $2,
       $3,
       'v1',
       'You are a test agent.',
       '{}'::jsonb,
       '{}'::jsonb,
       '["research.brief_synthesize"]'::jsonb,
       '{}'::jsonb,
       $4
     )`,
    [VERSION, AGENT, SPACE, now],
  );
  await db.pool.query(
    `UPDATE agents SET current_version_id = $2 WHERE id = $1 AND space_id = $3`,
    [AGENT, VERSION, SPACE],
  );
  await db.pool.query(
    `INSERT INTO credentials (
       id, space_id, owner_user_id, name, credential_type, secret_ref,
       scopes_json, created_at, updated_at
     ) VALUES ($1, $2, $3, 'Supervisor Test Credential', 'api_key', 'test-secret-ref', '{}'::jsonb, $4, $4)`,
    [CREDENTIAL, SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO model_providers (
       id, space_id, owner_user_id, name, provider_type, default_model,
       credential_id, enabled, capabilities_json, config_json, created_at, updated_at
     ) VALUES ($1, $2, $3, 'Supervisor Test Provider', 'openai', 'test-model', $4, true, '{}'::jsonb, '{}'::jsonb, $5, $5)`,
    [PROVIDER, SPACE, USER, CREDENTIAL, now],
  );
  await db.pool.query(
    `INSERT INTO model_provider_credentials (
       id, space_id, provider_id, credential_id, position, enabled, healthy,
       request_count, failure_count, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, 0, true, true, 0, 0, $5, $5)`,
    [PROVIDER_CREDENTIAL, SPACE, PROVIDER, CREDENTIAL, now],
  );
  await db.pool.query(
    `INSERT INTO model_provider_space_grants (
       id, provider_id, space_id, owner_user_id, granted_by_user_id,
       enabled, is_default, created_at, updated_at
     ) VALUES ($1, $2, $3, $4, $4, true, true, $5, $5)`,
    [PROVIDER_GRANT, PROVIDER, SPACE, USER, now],
  );
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,
       space_id,
       agent_id,
       name,
       runtime_key,
       backend_mode,
       model_provider_id,
       model_name,
       execution_host_id,
       workspace_mode,
       runtime_installation,
       runtime_config_json,
       runtime_policy_json,
       enabled,
       is_default,
       created_at,
       updated_at
     ) VALUES (
       $1,
       $2,
       $3,
       'Default',
       'opencode',
       'model_provider',
       $4,
       'test-model',
       $6,
       'managed',
       'managed:1.0.0',
       '{}',
       '{}',
       true,
       true,
       $5,
       $5
     )`,
    [PROFILE, SPACE, AGENT, PROVIDER, now, SERVER_HOST],
  );
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,
       space_id,
       agent_id,
       name,
       runtime_key,
       backend_mode,
       model_provider_id,
       model_name,
       execution_host_id,
       workspace_mode,
       runtime_installation,
       runtime_config_json,
       runtime_policy_json,
       enabled,
       is_default,
       created_at,
       updated_at
     ) VALUES (
       $1,
       $2,
       $3,
       'Fallback',
       'opencode',
       'model_provider',
       $4,
       'test-model',
       $6,
       'managed',
       'managed:1.0.0',
       '{}',
       '{}',
       true,
       false,
       $5,
       $5
     )`,
    [FALLBACK_PROFILE, SPACE, AGENT, PROVIDER, now, SERVER_HOST],
  );
});

describe("run attempts and supervisor against shared PostgreSQL", () => {
  it("continues after two controller losses on the same route and retains fallback for a real runtime failure", async () => {
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    const routing = new PgRouteDecisionRepository(db.pool);
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool));
    for (let number = 1; number <= 3; number++) {
      const run = await repository.getAgentRun(SPACE, runId);
      expect((await routing.routeRun(run!)).runtime_profile_id).toBe(PROFILE);
      await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
      const controllerLost = number < 3;
      await repository.markRunTerminal({
        run_id: runId, space_id: SPACE, status: controllerLost ? "orphaned" : "failed",
        error_json: { error_code: controllerLost ? EXECUTION_CONTROLLER_LOST : "adapter_runtime_error" },
        completed_at: new Date().toISOString(),
      });
      await finalizer.finalize(runId, SPACE);
      // Replaying finalization cannot consume recovery twice or enqueue twice.
      await expect(finalizer.finalize(runId, SPACE)).rejects.toBeInstanceOf(NonTerminalRunError);
      expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
      expect((await repository.getLatestRunAttempt(SPACE, runId))?.attempt_number).toBe(number + 1);
    }
    expect((await routing.routeRun((await repository.getAgentRun(SPACE, runId))!)).runtime_profile_id).toBe(FALLBACK_PROFILE);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "succeeded",
      output_text: "Completed the interrupted task", completed_at: new Date().toISOString() });
    await finalizer.finalize(runId, SPACE);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("succeeded");
    expect((await db.pool.query(
      `SELECT decision FROM run_supervisor_decisions WHERE run_id = $1 ORDER BY next_attempt_number`, [runId],
    )).rows).toEqual([
      { decision: "retry_same_route" }, { decision: "retry_same_route" }, { decision: "retry_fallback_route" },
    ]);
    expect((await db.pool.query(
      `SELECT count(*)::int AS count FROM jobs WHERE payload_json->>'run_id' = $1`, [runId],
    )).rows[0]?.count).toBe(3);
  });

  it.each([
    { name: "bounds repeated infrastructure interruptions", errors: [EXECUTION_CONTROLLER_LOST, EXECUTION_CONTROLLER_LOST, EXECUTION_CONTROLLER_LOST, EXECUTION_CONTROLLER_LOST], max: undefined },
    { name: "honors an explicit physical attempt cap", errors: [EXECUTION_CONTROLLER_LOST, EXECUTION_CONTROLLER_LOST], max: 2 },
    { name: "does not reset real runtime failure allowance", errors: [EXECUTION_CONTROLLER_LOST, EXECUTION_CONTROLLER_LOST, "adapter_runtime_error", "adapter_runtime_error"], max: undefined },
    { name: "does not grant extra recovery to an unclassified orphan", errors: ["orphaned", "orphaned"], max: undefined },
  ])("$name and releases an exhausted chat with a terminal result", async ({ errors, max }) => {
    const runId = await seedRun({ max_attempts: max, model_override_json: { chat_turn: { schema_version: "chat_turn.v1" } } });
    const repository = new PgRunRepository(db.pool);
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool));
    for (const [index, code] of errors.entries()) {
      await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
      const status = code === "adapter_runtime_error" ? "failed" : "orphaned";
      await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status,
        error_json: { error_code: code }, completed_at: new Date().toISOString() });
      await finalizer.finalize(runId, SPACE);
      expect((await repository.getRun(SPACE, runId))?.status).toBe(index === errors.length - 1 ? status : "queued");
    }
    expect((await repository.listRunAttempts(SPACE, runId))).toHaveLength(errors.length);
  });

  it("records physical attempts and retries the same route before human review", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const supervisor = new PgRunSupervisor(db.pool, new EvolutionSignalEmitter(db.pool));
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, supervisor);

    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
       VALUES ($1, $2, $3, 1, 'queued', now(), now())`,
      [randomUUID(), SPACE, runId],
    );
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "runtime_stall_timeout", error_text: "no output" },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);
    expect((await db.pool.query<{ settled: boolean }>(
      `SELECT settled_at IS NOT NULL AS settled
         FROM run_finalizations
        WHERE space_id = $1 AND run_id = $2
        ORDER BY finalized_at DESC
        LIMIT 1`,
      [SPACE, runId],
    )).rows[0]?.settled).toBe(true);

    const firstAttempt = await db.pool.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status FROM run_attempts WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    );
    expect(firstAttempt.rows).toEqual([
      { attempt_number: 1, status: "failed" },
      { attempt_number: 2, status: "queued" },
    ]);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs WHERE space_id = $1 AND payload_json->>'run_id' = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM evolution_signals
        WHERE space_id = $1 AND signal_type = 'supervisor_outcome'
          AND source_type = 'supervisor'`,
      [SPACE],
    )).rows[0]?.count).toBe("1");

    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "runtime_stall_timeout", error_text: "no output again" },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    const decisions = await db.pool.query<{ decision: string; reason_code: string }>(
      `SELECT decision, reason_code
         FROM run_supervisor_decisions decision
         JOIN run_attempts attempt
           ON attempt.id = decision.attempt_id
          AND attempt.space_id = decision.space_id
        WHERE decision.space_id = $1 AND decision.run_id = $2
        ORDER BY attempt.attempt_number`,
      [SPACE, runId],
    );
    expect(decisions.rows).toEqual([
      { decision: "retry_same_route", reason_code: "runtime_stall_timeout" },
      { decision: "human_review", reason_code: "retry_attempt_cap_reached" },
    ]);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs WHERE space_id = $1 AND payload_json->>'run_id' = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
  });

  it("leaves a non-retryable interactive chat failure terminal for its conversation reply", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({
      max_attempts: 2,
      model_override_json: {
        chat_turn: {
          schema_version: "chat_turn.v1",
          session_id: "chat-session",
          user_id: USER,
          user_message_id: "chat-message",
          agent_id: AGENT,
          agent_version_id: VERSION,
          project_id: null,
        },
      },
    });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: {
        error_code: "run_orchestration_failed",
        error_text: "Conversation context loading failed.",
      },
      completed_at: new Date().toISOString(),
    });

    const decision = await new PgRunSupervisor(db.pool).supervise({
      run: (await repository.getRun(SPACE, runId))!,
      attempt_number: 1,
      evaluation: {
        outcome_status: "failed",
        failure_reason_code: "run_orchestration_failed",
      },
    });

    expect(decision).toBeNull();
    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
         FROM run_supervisor_decisions
        WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("0");
  });

  it("leaves a refused resume terminal instead of holding it for a review whose resume would repeat it (ADR 0036 §15)", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repository = new PgRunRepository(db.pool);
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool));
    const failWith = async (errorCode: string) => {
      const runId = await seedRun({ max_attempts: 2 });
      await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
      await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
        error_json: { error_code: errorCode, error_text: "refused" }, completed_at: new Date().toISOString() });
      await finalizer.finalize(runId, SPACE);
      const decisions = await db.pool!.query<{ decision: string }>(
        "SELECT decision FROM run_supervisor_decisions WHERE space_id = $1 AND run_id = $2", [SPACE, runId]);
      return { status: (await repository.getRun(SPACE, runId))?.status, decisions: decisions.rows.map((row) => row.decision) };
    };
    // A Task Run whose parked session a Host reset retired: every attempt carries that session, so no review.
    for (const code of ["resume_session_unconfirmed", "isolated_session_resume_refused", "sensitive_resume_unconfirmed"]) {
      expect(await failWith(code)).toEqual({ status: "failed", decisions: [] });
    }
    // Another non-retryable failure of the same Run is still held for a person's review.
    expect(await failWith("cli_adapter_nonzero_exit")).toEqual({ status: "waiting_for_review", decisions: ["human_review"] });
  });

  it("retries semantic rejection through RunEvaluation and honors the attempt cap", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const finalizer = new PostRunFinalizationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      new PgRunSupervisor(db.pool),
    );

    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      output_json: {
        schema_version: "run_output.v1",
        status: "rejected",
        result: { rejection: { reason: "missing evidence" } },
      },
      error_json: { error_code: "semantic_rejection" },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
    expect((await repository.getLatestRunEvaluation(SPACE, runId))).toMatchObject({
      outcome_status: "failed",
      failure_layer: "task_spec",
      failure_reason_code: "semantic_rejection",
    });

    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "semantic_rejection" },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    expect((await db.pool.query<{ decision: string; reason_code: string }>(
      `SELECT decision, reason_code
         FROM run_supervisor_decisions decision
         JOIN run_attempts attempt
           ON attempt.id = decision.attempt_id
          AND attempt.space_id = decision.space_id
        WHERE decision.space_id = $1 AND decision.run_id = $2
        ORDER BY attempt.attempt_number`,
      [SPACE, runId],
    )).rows).toEqual([
      { decision: "retry_same_route", reason_code: "semantic_rejection" },
      { decision: "human_review", reason_code: "retry_attempt_cap_reached" },
    ]);
  });

  it.for(['resume', 'cancelled', 'offline'] as const)('confirms the previous physical launch before rebinding a resumed Run: %s', async (mode, ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const { HostConnectionRegistry } = await import('../src/modules/hosts/connectionRegistry.js');
    const { bindHostAttemptLaunch } = await import('../src/modules/runs/executionControl.js');
    const runId = await seedRun(), repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    const previous = randomUUID(), next = randomUUID();
    expect(await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: previous })).toBe(true);
    const hosts = new HostConnectionRegistry();
    let sent!: () => void;
    const requested = new Promise<void>(resolve => { sent = resolve; });
    const frames: unknown[] = [];
    if (mode !== 'offline') hosts.registerConnection('host', { send(frame) { frames.push(frame); sent(); }, close() {} });
    const binding = bindHostAttemptLaunch(repository, hosts, { space_id: SPACE, run_id: runId, host_id: 'host', launch_id: next });
    if (mode !== 'offline') {
      await requested;
      expect(frames).toEqual([{ type: 'terminate', run_id: runId, launch_id: previous, force: false }]);
      expect((await repository.getLatestRunAttempt(SPACE, runId))?.launch_id).toBe(previous);
      if (mode === 'cancelled') await repository.markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: new Date().toISOString(), reason: 'Stop while resuming', requested_by_user_id: USER });
      hosts.receiveComplete('host', runId, { exit_code: 0, timed_out: false, error: null }, previous);
    }
    expect(await binding).toBe(mode === 'resume' ? 'bound' : mode === 'offline' ? 'previous_launch_unconfirmed' : 'closed');
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.launch_id).toBe(mode === 'resume' ? next : previous);
  });

  it('fences competing launch replacements and a stale physical attempt', async ctx => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun(), repository = new PgRunRepository(db.pool), previous = randomUUID();
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: previous });
    expect(await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: randomUUID() })).toBe(false);
    const attempt = (await repository.getLatestRunAttempt(SPACE, runId))!, candidates = [randomUUID(), randomUUID()];
    const results = await Promise.all(candidates.map(launch_id => repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id, expected_launch_id: previous, expected_attempt_id: attempt.id })));
    expect(results.filter(Boolean)).toHaveLength(1);
    const winner = candidates[results.indexOf(true)]!;
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.launch_id).toBe(winner);
    expect(await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: randomUUID(), expected_launch_id: winner, expected_attempt_id: randomUUID() })).toBe(false);
  });

  it("keeps cancellation in cancelling until the terminal write confirms the attempt", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    expect(await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: randomUUID() })).toBe(true);
    const cancelling = await repository.markRunCancelling({
      run_id: runId,
      space_id: SPACE,
      requested_at: new Date().toISOString(),
      reason: "operator requested stop",
      requested_by_user_id: USER,
    });
    expect(cancelling?.status).toBe("cancelling");
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("cancelling");
    // A dispatch still being prepared when the stop landed cannot bind a
    // launch to the stopped attempt, so it never launches.
    expect(await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: randomUUID() })).toBe(false);

    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "cancelled",
      error_json: { error_code: "run_cancelled", confirmed_exit: true },
      completed_at: new Date().toISOString(),
    });
    const attempt = await repository.getLatestRunAttempt(SPACE, runId);
    expect(attempt?.status).toBe("cancelled");
    expect(attempt?.cancel_confirmed_at).toBeTruthy();
  });

  it("linearizes cancellation against execution-owned terminal publication", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    expect(await repository.tryAcquireExecutionLock({
      run_id: runId,
      worker_id: "worker-1",
      job_id: null,
    })).toBe(true);
    await insertProposalRow(db.pool, {
      spaceId: SPACE,
      createdByRunId: runId,
      createdByAgentId: AGENT,
      createdByUserId: USER,
      proposalType: "memory_create",
      title: "Staged output",
      payload: { content: "must not escape cancellation" },
      rationale: "Cancellation race fixture",
      visibility: "space_shared",
      status: "staged",
    });
    await repository.markRunCancelling({
      run_id: runId,
      space_id: SPACE,
      requested_at: new Date().toISOString(),
      reason: "operator requested stop",
      requested_by_user_id: USER,
    });

    const publicCancellation = await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "cancelled",
      error_json: { error_code: "run_cancelled" },
      completed_at: new Date().toISOString(),
    });
    expect(publicCancellation).toBeNull();
    const staleSuccess = await repository.publishRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "succeeded",
      output_json: { status: "succeeded" },
      completed_at: new Date().toISOString(),
    });
    expect(staleSuccess).toBeNull();

    const cancelled = await repository.publishRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "cancelled",
      error_json: { error_code: "run_cancelled" },
      completed_at: new Date().toISOString(),
    });
    expect(cancelled?.status).toBe("cancelled");
    expect((await db.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_execution_locks WHERE run_id = $1",
      [runId],
    )).rows[0]?.count).toBe("0");
    expect((await db.pool.query<{ status: string }>(
      "SELECT status FROM proposals WHERE created_by_run_id = $1",
      [runId],
    )).rows).toEqual([{ status: "rejected" }]);
  });

  it("selects terminal chat Runs for recovery before finalization exists", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await db.pool.query(
      `UPDATE runs
          SET model_override_json = jsonb_build_object(
            'chat_turn',
            jsonb_build_object(
              'schema_version', 'chat_turn.v1',
              'session_id', 'session-1',
              'user_id', $3::text,
              'user_message_id', 'message-1',
              'agent_id', $4::text,
              'agent_version_id', $5::text
            )
          )
        WHERE space_id = $1 AND id = $2`,
      [SPACE, runId, USER, AGENT, VERSION],
    );
    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "succeeded",
      output_json: { status: "succeeded" },
      completed_at: new Date().toISOString(),
    });

    expect(await repository.getLatestRunFinalization(SPACE, runId)).toBeNull();
    expect(await repository.listTerminalChatRunsAwaitingCompletion()).toContainEqual(expect.objectContaining({
      id: runId,
      space_id: SPACE,
    }));
  });

  it("serializes concurrent finalization before writing evaluation evidence", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "succeeded",
      output_json: { status: "succeeded" },
      completed_at: new Date().toISOString(),
    });

    const constrainedPool = new Pool({
      connectionString: db.connectionUri,
      max: 1,
      connectionTimeoutMillis: 2_000,
    });
    try {
      const constrainedRepository = new PgRunRepository(constrainedPool);
      const finalize = () => new PostRunFinalizationService(
        constrainedRepository,
        undefined,
        new EvolutionSignalEmitter(constrainedPool),
        new PgUsageRepository(constrainedPool),
      ).finalize(runId, SPACE);
      const results = await Promise.allSettled([finalize(), finalize(), finalize(), finalize()]);
      expect(results.some(result => result.status === "fulfilled")).toBe(true);
      for (const result of results) {
        if (result.status === "rejected") expect(result.reason).toMatchObject({ code: "finalization_in_progress" });
      }
      await finalize();
    } finally {
      await constrainedPool.end();
    }

    expect((await db.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_finalizations WHERE space_id = $1 AND run_id = $2",
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
    expect((await db.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_evaluations WHERE space_id = $1 AND run_id = $2",
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
  });

  it("leaves managed fail-fast runs failed for their owning operation", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({
      trigger_origin: "job",
      policy_context_json: {
        managed_execution: "source_post_processing",
        credential_pre_authorized: true,
        failure_policy: "fail_fast",
      },
    });
    const repository = new PgRunRepository(db.pool);
    const finalizer = new PostRunFinalizationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      new PgRunSupervisor(db.pool),
    );

    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "cli_adapter_nonzero_exit", error_text: "provider rejected the request" },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_supervisor_decisions WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("0");
  });

  it("never requeues a bounded ProviderTask Run as Agent work, whatever its failure", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repository = new PgRunRepository(db.pool);
    // Attended and failed with a retryable code: an Agent Run here would be
    // requeued on `agent_run`. A ProviderTask Run's retries are its own job's.
    const run = await repository.createQueuedProviderTaskRun({
      space_id: SPACE, user_id: USER, trigger_origin: "manual", run_type: "agent",
      task: "test_bounded_task", prompt: "Bounded task", project_id: null,
      contract_snapshot: { source: { kind: "direct", id: SPACE } },
    });
    await repository.markRunTerminal({
      run_id: run.id,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "provider_rate_limit", error_text: "rate limited" },
      completed_at: new Date().toISOString(),
    });
    const finalizer = new PostRunFinalizationService(
      repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool),
    );
    await finalizer.finalize(run.id, SPACE);

    expect((await repository.getRun(SPACE, run.id))?.status).toBe("failed");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_supervisor_decisions WHERE space_id = $1 AND run_id = $2`,
      [SPACE, run.id],
    )).rows[0]?.count).toBe("0");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs WHERE job_type = 'agent_run' AND payload_json->>'run_id' = $1`,
      [run.id],
    )).rows[0]?.count).toBe("0");
  });

  it("automatically retries transient managed failures before returning final failure to the owning operation", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({
      trigger_origin: "system",
      max_attempts: 2,
      policy_context_json: {
        managed_execution: "project_research",
        credential_pre_authorized: true,
        failure_policy: "fail_fast",
      },
    });
    const repository = new PgRunRepository(db.pool);
    const finalizer = new PostRunFinalizationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      new PgRunSupervisor(db.pool),
    );

    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: {
        error_code: "provider_network_error",
        error_text: "Provider connection timed out",
      },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
    expect((await db.pool.query<{ decision: string }>(
      `SELECT decision FROM run_supervisor_decisions
        WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows).toEqual([{ decision: "retry_same_route" }]);

    await repository.markRunRunning({
      run_id: runId,
      space_id: SPACE,
      started_at: new Date().toISOString(),
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: {
        error_code: "provider_network_error",
        error_text: "Provider connection timed out again",
      },
      completed_at: new Date().toISOString(),
    });
    await finalizer.finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_supervisor_decisions
        WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
  });

  it("routes ordinary Server Agent Runs without a Host thread and retries through the provider-bound C2 fallback", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const routing = new PgRouteDecisionRepository(db.pool);
    const initial = await repository.getAgentRun(SPACE, runId);
    if (!initial) throw new Error("seeded run not found");
    const first = await routing.routeRun(initial);
    expect(first.runtime_profile_id).toBe(PROFILE);
    expect(first.runtime_profile_snapshot_json).toMatchObject({
      execution_host_id: SERVER_HOST,
      runtime_installation: "managed:1.0.0",
    });
    expect(first.model_override_json).not.toHaveProperty("host_thread");
    expect(await routing.hasFallbackRoute({ space_id: SPACE, id: runId })).toBe(true);

    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
       VALUES ($1, $2, $3, 2, 'queued', now(), now())`,
      [randomUUID(), SPACE, runId],
    );
    const fallback = await routing.routeRun(initial);
    expect(fallback.runtime_profile_id).toBe(FALLBACK_PROFILE);
    expect(fallback.model_provider_id).toBe(PROVIDER);
  });

  it("reports no fallback route once every Profile in the chain has been tried", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 4 });
    const routing = new PgRouteDecisionRepository(db.pool);
    const decision = (attempt: number, selected: string, chain: string[]) => db.pool.query(
      `INSERT INTO route_decisions (
         id, space_id, run_id, attempt_number, status, selected_runtime_profile_id, selected_runtime_key,
         selected_model_provider_id, reason, hints_json, candidates_json, rejected_json, fallback_chain_json,
         score_trace_json, created_at
       ) VALUES ($1, $2, $3, $4, 'selected', $5, 'opencode', NULL, 'test', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
                 $6::jsonb, '[]'::jsonb, now())`,
      [randomUUID(), SPACE, runId, attempt, selected, JSON.stringify(chain)],
    );
    await decision(1, PROFILE, [PROFILE, FALLBACK_PROFILE]);
    expect(await routing.hasFallbackRoute({ space_id: SPACE, id: runId })).toBe(true);
    // The remainder ran out on attempt 3, so routing was unconstrained and the
    // chain names the Profile attempt 1 already failed on: not a fallback.
    await decision(2, FALLBACK_PROFILE, [FALLBACK_PROFILE]);
    await decision(3, FALLBACK_PROFILE, [FALLBACK_PROFILE, PROFILE]);
    expect(await routing.hasFallbackRoute({ space_id: SPACE, id: runId })).toBe(false);
  });

  it("takes runtime capabilities from the current AgentVersion, not a Runtime Profile bag", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const routing = new PgRouteDecisionRepository(db.pool);
    const candidates = await routing.listCandidates(SPACE, AGENT, USER);
    expect(candidates).toHaveLength(2);
    // Both deployment Profiles of one Agent answer for the same declaration:
    // capabilities are AgentVersion authority and a Profile never restates them.
    expect(candidates.map((candidate) => candidate.capabilities))
      .toEqual([["research.brief_synthesize"], ["research.brief_synthesize"]]);

    await db.pool.query(
      `UPDATE agent_runtime_profiles
          SET runtime_config_json = '{"capabilities":["runtime.profile_bag"]}'::jsonb
        WHERE space_id = $1 AND id = $2`,
      [SPACE, PROFILE],
    );
    const afterProfileEdit = await routing.listCandidates(SPACE, AGENT, USER);
    expect(afterProfileEdit.find((candidate) => candidate.runtime_profile_id === PROFILE)?.capabilities)
      .toEqual(["research.brief_synthesize"]);

    await db.pool.query(
      `UPDATE agent_versions SET capabilities_json = '[]'::jsonb WHERE space_id = $1 AND id = $2`,
      [SPACE, VERSION],
    );
    const afterVersionEdit = await routing.listCandidates(SPACE, AGENT, USER);
    expect(afterVersionEdit.map((candidate) => candidate.capabilities)).toEqual([[], []]);
  });

  it("revalidates a persisted route against the current ACP hard filter", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const routing = new PgRouteDecisionRepository(db.pool);
    const initial = await repository.getAgentRun(SPACE, runId);
    if (!initial) throw new Error("seeded run not found");
    await db.pool.query(
      `INSERT INTO route_decisions (
         id, space_id, run_id, attempt_number, status,
         selected_runtime_profile_id, selected_runtime_key, selected_model_provider_id,
         reason, hints_json, candidates_json, rejected_json, fallback_chain_json,
         score_trace_json, created_at
       ) VALUES ($1, $2, $3, 1, 'selected', $4, 'opencode', $5,
                 'prior persisted selection', '{}'::jsonb, '[]'::jsonb, '[]'::jsonb,
                 $6::jsonb, '{}'::jsonb, now())`,
      [randomUUID(), SPACE, runId, PROFILE, PROVIDER, JSON.stringify([PROFILE, FALLBACK_PROFILE])],
    );
    await db.pool.query(`UPDATE hosts SET capabilities_json = '{}'::jsonb WHERE id = $1`, [SERVER_HOST]);
    await expect(routing.routeRun(initial)).rejects.toMatchObject({
      code: "route_selected_profile_unavailable",
    });
  });

  it("keeps approval-paused attempts resumable without inventing a duplicate attempt", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    const paused = await repository.markRunWaitingForReview({
      run_id: runId,
      space_id: SPACE,
      approval_code: "policy_requires_approval_runtime_execute",
      message: "approval required",
      risk_level: "high",
      paused_at: new Date().toISOString(),
    });
    expect(paused?.status).toBe("waiting_for_review");
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("waiting_for_review");

    await repository.grantRunApprovalAndRequeue({
      run_id: runId,
      space_id: SPACE,
      granted_by_user_id: USER,
      granted_at: new Date().toISOString(),
    });
    const requeuedAttempt = await repository.getLatestRunAttempt(SPACE, runId);
    expect(requeuedAttempt?.status).toBe("queued");
    expect(requeuedAttempt?.error_code).toBe("policy_requires_approval_runtime_execute");
    expect(requeuedAttempt?.error_json).toMatchObject({
      error_code: "policy_requires_approval_runtime_execute",
      approval_granted_by_user_id: USER,
    });
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    const attempts = await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_attempts WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    );
    expect(attempts.rows[0]?.count).toBe("1");
  });

  it("keeps each attempt's verification results and stamps evidence with the producing attempt", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const verifications = new PgVerificationRepository(db.pool);
    const check = (status: "passed" | "failed") => [{
      verifier_type: "output_schema",
      verifier_version: "verification_engine.v1",
      status: status as "passed" | "failed",
      summary: `schema ${status}`,
      evidence_refs_json: {},
      details_json: {},
      started_at: new Date().toISOString(),
      completed_at: new Date().toISOString(),
    }];

    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    const backfilled = await repository.getLatestRunAttempt(SPACE, runId);
    expect(backfilled?.attempt_number).toBe(1);
    expect(backfilled?.error_json).toMatchObject({ error_code: "attempt_backfilled_on_dispatch" });
    await verifications.upsertResults(SPACE, runId, check("failed"));
    await repository.appendRunEvent({
      run_id: runId,
      space_id: SPACE,
      event_type: "validation_completed",
      status: "failed",
    });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "runtime_stall_timeout" },
      completed_at: new Date().toISOString(),
    });

    await repository.requeueRunForRetry({
      run_id: runId,
      space_id: SPACE,
      updated_at: new Date().toISOString(),
      reason_code: "runtime_stall_timeout",
      attempt_number: 2,
    });
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await verifications.upsertResults(SPACE, runId, check("passed"));

    const rows = await db.pool.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status FROM verification_results
        WHERE space_id = $1 AND run_id = $2 ORDER BY attempt_number`,
      [SPACE, runId],
    );
    expect(rows.rows).toEqual([
      { attempt_number: 1, status: "failed" },
      { attempt_number: 2, status: "passed" },
    ]);
    const current = await repository.listVerificationResults(SPACE, runId);
    expect(current.map((row) => [row.attempt_number, row.status])).toEqual([[2, "passed"]]);

    const events = await db.pool.query<{ attempt_number: number | null; event_type: string }>(
      `SELECT attempt_number, event_type FROM run_events
        WHERE space_id = $1 AND run_id = $2 ORDER BY event_index`,
      [SPACE, runId],
    );
    expect(events.rows).toEqual([{ attempt_number: 1, event_type: "validation_completed" }]);
    await repository.appendRunEvent({
      run_id: runId,
      space_id: SPACE,
      event_type: "validation_completed",
      status: "succeeded",
    });
    expect((await db.pool.query<{ attempt_number: number | null }>(
      `SELECT attempt_number FROM run_events
        WHERE space_id = $1 AND run_id = $2 ORDER BY event_index DESC LIMIT 1`,
      [SPACE, runId],
    )).rows[0]?.attempt_number).toBe(2);
  });

  it("allows a human to abandon a supervisor-held run and finalize it", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 1 });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "adapter_runtime_error" },
      completed_at: new Date().toISOString(),
    });
    await repository.holdRunForSupervisorReview({
      run_id: runId,
      space_id: SPACE,
      updated_at: new Date().toISOString(),
      reason_code: "retry_attempt_cap_reached",
      message: "review required",
    });
    const abandoned = await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "cancelled",
      output_json: {},
      error_json: { error_code: "run_abandoned", abandoned_by_user_id: USER },
      completed_at: new Date().toISOString(),
    });
    expect(abandoned?.status).toBe("cancelled");
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("cancelled");
    const finalization = await new PostRunFinalizationService(repository).finalize(runId, SPACE);
    expect(finalization.outcome_status).toBe("failed");
  });

  it("resumes a supervisor terminal hold as a new explicitly authorized attempt", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 1 });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "adapter_runtime_error", runtime_failure: { category: 'configuration', message: 'repair startup failed' }, runtime_target: { host_id: 'retained-host' } },
      completed_at: new Date().toISOString(),
    });
    await repository.holdRunForSupervisorReview({
      run_id: runId,
      space_id: SPACE,
      updated_at: new Date().toISOString(),
      reason_code: "retry_attempt_cap_reached",
      message: "review required",
    });
    const held = await repository.getRun(SPACE,runId);
    expect(held?.error_json).toMatchObject({ supervisor_review:true, supervisor_failure: {error_code:'adapter_runtime_error',runtime_failure:{message:'repair startup failed'},runtime_target:{host_id:'retained-host'}} });
    expect((await repository.getLatestRunAttempt(SPACE,runId))?.error_json).toMatchObject({ supervisor_failure:{error_code:'adapter_runtime_error',runtime_failure:{message:'repair startup failed'}} });
    const resumed = await repository.resumeRunAfterSupervisorReview({
      run_id: runId,
      space_id: SPACE,
      resumed_by_user_id: USER,
      resumed_at: new Date().toISOString(),
    });
    expect(resumed?.status).toBe("queued");
    // The review the first attempt waited for is over: it gets its terminal
    // outcome back, and only the new attempt is open.
    expect((await db.pool.query<{ attempt_number: number; status: string }>(
      `SELECT attempt_number, status
         FROM run_attempts WHERE space_id = $1 AND run_id = $2 ORDER BY attempt_number`,
      [SPACE, runId],
    )).rows).toEqual([
      { attempt_number: 1, status: "failed" },
      { attempt_number: 2, status: "queued" },
    ]);
  });

  it("does not requeue an approval-paused run while its execution lock is still held", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    expect(await repository.tryAcquireExecutionLock({ run_id: runId, worker_id: "worker-1" })).toBe(true);
    // A policy pause is written while the executor still owns the Run. A job
    // queued at this moment finds the lock, ends as a duplicate, and leaves
    // the Run queued with nothing left to run it.
    await repository.markRunWaitingForReview({
      run_id: runId,
      space_id: SPACE,
      approval_code: "policy_requires_approval_runtime_execute",
      message: "approval required",
      risk_level: "high",
      paused_at: new Date().toISOString(),
    });
    const grant = { run_id: runId, space_id: SPACE, granted_by_user_id: USER, granted_at: new Date().toISOString() };
    expect(await repository.grantRunApprovalAndRequeue(grant)).toBeNull();
    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    await expect(new PostRunFinalizationService(repository).finalize(runId, SPACE)).rejects.toBeInstanceOf(NonTerminalRunError);
    expect(await repository.getLatestRunFinalization(SPACE, runId)).toBeNull();

    await repository.releaseExecutionLock(runId);
    expect((await repository.grantRunApprovalAndRequeue(grant))?.status).toBe("queued");
  });

  it("records no decision for a Run another finalizer already requeued", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
       VALUES ($1, $2, $3, 1, 'queued', now(), now())`,
      [randomUUID(), SPACE, runId],
    );
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "failed",
      error_json: { error_code: "runtime_stall_timeout", error_text: "no output" },
      completed_at: new Date().toISOString(),
    });
    const stale = (await repository.getRun(SPACE, runId))!;
    // Two finalizers read the failed Run; the first one's Supervisor has
    // already retried it, so attempt 2 is queued and has not run.
    expect(await repository.requeueRunForRetry({
      run_id: runId,
      space_id: SPACE,
      updated_at: new Date().toISOString(),
      reason_code: "runtime_stall_timeout",
      attempt_number: 2,
    })).not.toBeNull();

    const supervisor = new PgRunSupervisor(db.pool, new EvolutionSignalEmitter(db.pool));
    expect(await supervisor.supervise({
      run: stale,
      attempt_number: 1,
      evaluation: { failure_reason_code: "runtime_stall_timeout", outcome_status: "failed" },
    })).toBeNull();

    // No human_review decision hangs on an attempt that has not failed yet —
    // one there would swallow the real supervision when it does.
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_supervisor_decisions WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("0");
    expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
    expect(await repository.getLatestRunAttempt(SPACE, runId)).toMatchObject({ attempt_number: 2, status: "queued" });
  });

  it("resumes owed settlement after the Supervisor holds a failed Run for review", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runId = await seedRun({ max_attempts: 1 });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "credentials_missing" }, completed_at: new Date().toISOString() });
    let unavailable = true;
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, {
      reconcilers: () => [{ key: "project_work", settle: async () => {
        if (unavailable) throw new Error("Transient settlement failure");
      } }],
    }, new PgRunSupervisor(db.pool));
    await expect(finalizer.finalize(runId, SPACE)).rejects.toMatchObject({ code: "settlement_pending" });
    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    // Make the durable backoff due without sleeping or changing the Run.
    await db.pool.query(`UPDATE run_finalizations SET settlement_json = settlement_json - 'next_attempt_at'
      WHERE run_id = $1`, [runId]);
    expect(await repository.listUnsettledFinalizations()).toContainEqual(expect.objectContaining({ run_id: runId, space_id: SPACE }));
    const laterRun = await seedRun();
    await db.pool.query("UPDATE runs SET status = 'failed' WHERE id = $1", [laterRun]);
    await db.pool.query(
      `INSERT INTO run_finalizations (id, space_id, run_id, attempt_number, status, finalized_at, created_at)
       SELECT 'zzzz-settlement-next', space_id, $2, 1, 'completed', finalized_at, created_at
         FROM run_finalizations WHERE run_id = $1`,
      [runId, laterRun],
    );
    const [cursor] = await repository.listUnsettledFinalizations(1);
    expect(cursor?.run_id).toBe(runId);
    const next = await repository.listUnsettledFinalizations(1, cursor);
    expect(next).toEqual([expect.objectContaining({ run_id: laterRun, created_at: cursor?.created_at })]);
    expect(await repository.listUnsettledFinalizations(1, next[0])).toEqual([]);
    await db.pool.query("DELETE FROM run_finalizations WHERE run_id = $1", [laterRun]);
    unavailable = false;
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    await resumeUnsettledRuns(config, repository, undefined, new RunMaterializationService(config, db.pool, finalizer));
    expect((await repository.getLatestRunFinalization(SPACE, runId))?.settled_at).toBeTruthy();
    expect(await repository.listUnsettledFinalizations()).not.toContainEqual(expect.objectContaining({ run_id: runId, space_id: SPACE }));
    expect(await repository.listRunSupervisorDecisions(SPACE, runId)).toHaveLength(1);
    expect(await repository.listRunAttempts(SPACE, runId)).toHaveLength(1);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
  });

  it("pages cancellation intents with equal timestamps and skips Runs with an active cancellation Job", async (ctx) => {
    if (!db.available) return ctx.skip();
    const ids = (await Promise.all([seedRun(), seedRun(), seedRun()])).sort();
    await db.pool.query(
      "UPDATE runs SET status = 'cancelling', created_at = $2 WHERE id = ANY($1::varchar[])",
      [ids, "2026-01-01T00:00:00Z"],
    );
    await new PgJobQueueRepository(db.pool, settleRunBehindJob).ensureRunCancellationJob(SPACE, ids[1]!);

    const repository = new PgRunRepository(db.pool);
    const [first] = await repository.listCancellingRunsWithoutCanceller(1);
    expect(first?.id).toBe(ids[0]);
    const second = await repository.listCancellingRunsWithoutCanceller(1, first);
    expect(second.map(row => row.id)).toEqual([ids[2]]);
    expect(await repository.listCancellingRunsWithoutCanceller(1, second[0])).toEqual([]);
  });

  it("caps settlement backoff after many failed passes without overflowing", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "succeeded", completed_at: new Date().toISOString() });
    const finalization = await new PostRunFinalizationService(repository).finalize(runId, SPACE);
    await db.pool.query(`UPDATE run_finalizations SET settlement_attempts = 32 WHERE id = $1`, [finalization.id]);
    const at = new Date().toISOString();
    await repository.recordRunSettlement(SPACE, finalization.id, {
      completed: [], failure: { key: "project_work", error_code: "reconciler_failed", message: "Still unavailable" }, at,
    });
    const saved = (await repository.getLatestRunFinalization(SPACE, runId))!;
    expect(saved.settled_at).toBeNull();
    expect(saved.settlement_attempts).toBe(33);
    expect(new Date((saved.settlement_json as { next_attempt_at: string }).next_attempt_at).getTime() - new Date(at).getTime())
      .toBe(60 * 60 * 1_000);
  });

  it("reuses the attempt's evaluation when finalization is retried after a partial failure", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: "succeeded",
      output_json: { status: "succeeded" },
      completed_at: new Date().toISOString(),
    });
    // A first pass wrote its evaluation and stopped before the finalization
    // row. Without that row the retry is not a no-op.
    const prior = await repository.insertRunEvaluation({
      space_id: SPACE,
      run_id: runId,
      outcome_status: "passed",
      trajectory_status: "acceptable",
      evidence_json: { attempt_number: 1 },
      evaluated_at: new Date().toISOString(),
    });

    const finalization = await new PostRunFinalizationService(repository).finalize(runId, SPACE);

    expect(finalization.run_evaluation_id).toBe(prior.id);
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM run_evaluations WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("1");
  });

  it("never finalizes a queued successor from the prior attempt's terminal snapshot", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "runtime_stall_timeout" }, completed_at: new Date().toISOString() });
    const firstFinalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool));
    let interleaved = false;
    class ConcurrentFinalizerRepository extends PgRunRepository {
      override async getRun(spaceId: string, id: string) {
        const snapshot = await super.getRun(spaceId, id);
        if (!interleaved) {
          interleaved = true;
          // Another finalizer commits the retry after this reader saw the
          // failed Run, before it reads the current physical attempt.
          await firstFinalizer.finalize(id, spaceId);
        }
        return snapshot;
      }
    }
    await expect(new PostRunFinalizationService(new ConcurrentFinalizerRepository(db.pool)).finalize(runId, SPACE))
      .rejects.toBeInstanceOf(NonTerminalRunError);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("queued");
    expect((await db.pool.query(`SELECT attempt_number FROM run_finalizations WHERE run_id = $1`, [runId])).rows)
      .toEqual([{ attempt_number: 1 }]);
    expect((await db.pool.query(`SELECT evidence_json->>'attempt_number' AS attempt FROM run_evaluations WHERE run_id = $1`, [runId])).rows)
      .toEqual([{ attempt: "1" }]);
  });

  it("does not supervise a later failed attempt using an earlier attempt's evaluation", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runId = await seedRun({ max_attempts: 3 });
    const repository = new PgRunRepository(db.pool);
    const supervisor = new PgRunSupervisor(db.pool);
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, supervisor);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "runtime_stall_timeout" }, completed_at: new Date().toISOString() });
    const stale = (await repository.getRun(SPACE, runId))!;
    await finalizer.finalize(runId, SPACE);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "credentials_missing" }, completed_at: new Date().toISOString() });
    expect(await supervisor.supervise({ run: stale, attempt_number: 1,
      evaluation: { failure_reason_code: "runtime_stall_timeout", outcome_status: "failed" } })).toBeNull();
    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect((await repository.listRunSupervisorDecisions(SPACE, runId))).toHaveLength(1);
    await finalizer.finalize(runId, SPACE);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    expect(await repository.listRunSupervisorDecisions(SPACE, runId)).toContainEqual(
      expect.objectContaining({ attempt_id: (await repository.getLatestRunAttempt(SPACE, runId))!.id,
        decision: "human_review", reason_code: "credentials_missing" }),
    );
  });

  it("keeps an earlier finalization replay from settling a later attempt", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runId = await seedRun({ max_attempts: 3 });
    const repository = new PgRunRepository(db.pool);
    const supervisor = new PgRunSupervisor(db.pool);
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, supervisor);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "runtime_stall_timeout" }, completed_at: new Date().toISOString() });
    class DelayedFinalizerRepository extends PgRunRepository {
      override async withRunFinalizationLock<T>(spaceId: string, id: string, attemptNumber: number, version: string,
        fn: (locked: PgRunRepository) => Promise<T>): Promise<T> {
        await finalizer.finalize(id, spaceId);
        await repository.markRunRunning({ run_id: id, space_id: spaceId, started_at: new Date().toISOString() });
        await repository.markRunTerminal({ run_id: id, space_id: spaceId, status: "failed",
          error_json: { error_code: "credentials_missing" }, completed_at: new Date().toISOString() });
        return super.withRunFinalizationLock(spaceId, id, attemptNumber, version, fn);
      }
    }
    const replay = await new PostRunFinalizationService(new DelayedFinalizerRepository(db.pool),
      undefined, undefined, undefined, undefined, supervisor).finalize(runId, SPACE);
    expect(replay.attempt_number).toBe(1);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect(await repository.listRunSupervisorDecisions(SPACE, runId)).toHaveLength(1);
    expect((await db.pool.query(`SELECT evidence_json->>'attempt_number' AS attempt FROM run_evaluations WHERE run_id = $1`, [runId])).rows)
      .toEqual([{ attempt: "1" }]);
    expect((await finalizer.finalize(runId, SPACE)).attempt_number).toBe(2);
  });

  it("leaves a fast successor to its own finalization after the Supervisor retries", async (ctx) => {
    if (!db.available) return ctx.skip();
    const taskId = randomUUID();
    await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, status, owner_user_id, created_at, updated_at)
      VALUES ($1,$2,$3,'Retried task','in_progress',$4,now(),now())`, [taskId, SPACE, PROJECT, USER]);
    const runId = await seedRun({ max_attempts: 3 });
    await db.pool.query(`UPDATE runs SET contract_snapshot_json = jsonb_set(contract_snapshot_json, '{source,id}', to_jsonb($2::text))
      WHERE id = $1`, [runId, taskId]);
    await db.pool.query(`INSERT INTO task_runs (id, space_id, task_id, run_id, role, created_at)
      VALUES ($1,$2,$3,$4,'primary',now())`, [randomUUID(), SPACE, taskId, runId]);
    const repository = new PgRunRepository(db.pool);
    const realSupervisor = new PgRunSupervisor(db.pool);
    const supervisor: RunSupervisorPort = {
      async supervise(input) {
        const decision = await realSupervisor.supervise(input);
        if (decision?.decision === "retry_same_route") {
          // A second worker can finish the successor as soon as the retry
          // transaction commits, before the first finalizer reaches settlement.
          await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
          await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
            error_json: { error_code: "credentials_missing" }, completed_at: new Date().toISOString() });
        }
        return decision;
      },
    };
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, {
      reconcilers: () => [{ key: "project_work", settle: async run => { await settleTasksForRun(db.pool, run.space_id, run.id); } }],
    }, supervisor);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "runtime_stall_timeout" }, completed_at: new Date().toISOString() });
    expect((await finalizer.finalize(runId, SPACE)).attempt_number).toBe(1);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("failed");
    expect((await db.pool.query(`SELECT status FROM tasks WHERE id = $1`, [taskId])).rows[0]?.status).toBe("in_progress");
    expect((await db.pool.query(`SELECT 1 FROM project_work_events WHERE subject_id = $1 AND event_kind = 'task.run_settled'`, [taskId])).rows)
      .toHaveLength(0);

    expect((await finalizer.finalize(runId, SPACE)).attempt_number).toBe(2);
    expect((await db.pool.query(`SELECT status FROM tasks WHERE id = $1`, [taskId])).rows[0]?.status).toBe("waiting_for_review");
    expect((await db.pool.query(`SELECT 1 FROM project_work_events WHERE subject_id = $1 AND event_kind = 'task.run_settled'`, [taskId])).rows)
      .toHaveLength(1);
  });

  it.each(["runtime_stall_timeout", EXECUTION_CONTROLLER_LOST])("enforces a run cost cap before retrying %s", async (code) => {
    const runId = await seedRun({ max_cost: 1 });
    const repository = new PgRunRepository(db.pool);
    const usage = new PgUsageRepository(db.pool);
    const instanceId = await usage.getOrCreateInstanceId();
    await usage.appendEvent(normalizeUsageObservation(
      {
        space_id: SPACE,
        event_type: "llm.generation",
        source_type: "local_run",
        execution_channel: "managed_api",
        run_id: runId,
        agent_id: AGENT,
        estimated_cost_usd: 1.25,
        cost_accuracy: "catalog",
        usage_details: { input: 10, output: 10 },
        usage_accuracy: "estimated",
        idempotency_key: `supervisor-cost:${runId}`,
      },
      instanceId,
      {
        owner_user_id: USER,
        visibility: "space_shared",
        access_level: "full",
        source_resource_type: null,
        source_resource_id: null,
        project_folder_id: null,
        project_id: null,
        grant_snapshots: [],
      },
    ));

    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.markRunTerminal({
      run_id: runId,
      space_id: SPACE,
      status: code === EXECUTION_CONTROLLER_LOST ? "orphaned" : "failed",
      error_json: { error_code: code },
      completed_at: new Date().toISOString(),
    });
    await new PostRunFinalizationService(
      repository,
      undefined,
      undefined,
      undefined,
      undefined,
      new PgRunSupervisor(db.pool),
    ).finalize(runId, SPACE);

    expect((await repository.getRun(SPACE, runId))?.status).toBe("waiting_for_review");
    expect((await db.pool.query<{ decision: string }>(
      `SELECT decision FROM run_supervisor_decisions WHERE space_id = $1 AND run_id = $2`,
      [SPACE, runId],
    )).rows[0]?.decision).toBe("budget_exceeded");
    expect((await db.pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM jobs WHERE space_id = $1 AND payload_json->>'run_id' = $2`,
      [SPACE, runId],
    )).rows[0]?.count).toBe("0");
  });

  it.each(["reclaim", "fail", "cancel"])("lets %s retire the old job without ending or repositioning the supervisor's successor", async (ending) => {
    const runId = await seedRun({max_attempts: 2});
    const runs = new PgRunRepository(db.pool);
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const old = new Date(Date.now() - 7_200_000);
    const job = await jobs.enqueue({job_type:"agent_run", space_id:SPACE, user_id:USER,
      agent_id:AGENT, payload:{run_id:runId}, max_attempts:1}, old);
    expect((await jobs.claimNextAgentRun("old-worker", old))?.id).toBe(job.id);
    expect(await jobs.startJob(job.id, "old-worker", old)).toBe(true);
    await runs.markRunRunning({run_id:runId,space_id:SPACE,started_at:old.toISOString()});
    await runs.markRunTerminal({run_id:runId,space_id:SPACE,status:"failed",completed_at:old.toISOString(),
      error_json:{error_code:"runtime_stall_timeout"}});
    await new PostRunFinalizationService(runs, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool)).finalize(runId,SPACE);
    expect((await runs.getRun(SPACE, runId))?.status).toBe("queued");
    expect(await runs.tryAcquireExecutionLock({run_id:runId,worker_id:"old-worker",job_id:job.id})).toBe(false);
    if (ending === "reclaim") expect(await jobs.reclaimStuckJobs(600)).toMatchObject({reclaimed_count:1, exhausted_jobs:[]});
    if (ending === "fail") expect(await jobs.failJob(job.id, "late failure", "old-worker")).toBe("cancelled");
    if (ending === "cancel") expect(await jobs.cancelJob(job.id, "old-worker")).toBe(true);
    expect((await runs.getRun(SPACE, runId))?.status).toBe("queued");
    const successor = await jobs.claimNextAgentRun("new-worker");
    expect(successor?.payload_json).toMatchObject({run_id:runId, supervisor_attempt:2});
    expect(successor?.id).not.toBe(job.id);
  });

  it.each(["running", "cancelling"])("reclaims a lost %s dispatch only after its Host confirms exit", async (status) => {
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    const jobs = new PgJobQueueRepository(db.pool, settleRunBehindJob);
    const old = new Date(Date.now() - 7_200_000);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: old.toISOString() });
    const launchId = randomUUID(), thread = randomUUID();
    await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: launchId });
    const attempt = { spaceId: SPACE, runId, number: 1 };
    if (status === "running") {
      await db.pool.query("UPDATE runs SET runtime_key='claude_code' WHERE id=$1", [runId]);
      const actor = await repository.resolveRunActorId({space_id:SPACE, instructed_by_user_id:USER}, "job");
      await repository.createRunStep({run_id:runId,space_id:SPACE,actor_id:actor,step_type:"adapter_started",status:"running"});
      const save = usageCheckpointSink(db.pool, attempt);
      await save({launchId:randomUUID(),installation:"own",usage:{total_tokens:500}});
      expect(await interruptedUsage(db.pool, attempt)).toBeNull();
      await save({launchId,installation:"own",usage:{input_tokens:10,output_tokens:5,total_tokens:15}});
      await save({launchId,installation:"own",usage:{input_tokens:15,output_tokens:10,total_tokens:25}});
      expect(await interruptedUsage(db.pool, attempt)).toMatchObject({result:{usage:{total_tokens:25}}});
      expect(await interruptedUsage(db.pool, {...attempt,number:2})).toBeNull();
      // The session it works in, on a thread that never heard of one.
      await db.pool.query(`INSERT INTO host_threads (id,space_id,execution_host_id,workspace_mode,agent_id,container_kind,container_user_id,runtime_key,runtime_installation,created_by_user_id,created_at,updated_at)
        VALUES ($1,$2,$3,'managed',$4,'direct',$5,'claude_code','own',$5,now(),now())`, [thread,SPACE,SERVER_HOST,AGENT,USER]);
      await db.pool.query(`UPDATE runs SET host_task_thread_id=$2, model_override_json=COALESCE(model_override_json,'{}'::jsonb)||'{"host_thread":{"runtime_session_id":null}}'::jsonb WHERE id=$1`, [runId,thread]);
      const track = sessionCheckpointSink(db.pool, attempt);
      await track({launchId:randomUUID(),sessionId:"another-launch",contextWindow:null});
      expect(await interruptedSession(db.pool, attempt)).toBeNull();
      await Promise.all([track({launchId,sessionId:"lost-session",contextWindow:null}),
        track({launchId,sessionId:"lost-session",contextWindow:{used:50_000,size:1_000_000}}),
        track({launchId,sessionId:"lost-session",contextWindow:{used:90_000,size:1_000_000}})]);
      expect(await interruptedSession(db.pool, attempt)).toEqual({session_id:"lost-session",launch_id:launchId,context_window:{used:90_000,size:1_000_000}});
      expect(await interruptedSession(db.pool, {...attempt,number:2})).toBeNull();
    }
    if (status === "cancelling") await repository.markRunCancelling({ run_id: runId, space_id: SPACE, requested_at: old.toISOString() });
    const job = await jobs.enqueue({ job_type: "agent_run", space_id: SPACE, user_id: USER,
      agent_id: AGENT, payload: { run_id: runId }, max_attempts: 1 }, old);
    await jobs.claimNext("lost-worker", ["agent_run"], old);
    await repository.tryAcquireExecutionLock({ run_id: runId, worker_id: "lost-worker", job_id: job.id });
    // Startup must not terminalize a process that may still own its directory.
    expect(await repository.recoverStaleRuns(60)).toBe(0);
    expect(await jobs.reclaimStuckJobs(600)).toMatchObject({ reclaimed_count: 1, exhausted_jobs: [] });
    const reclaimed = await jobs.claimNext("new-worker", ["agent_run"]);
    expect(reclaimed?.id).toBe(job.id);
    const registry = new HostConnectionRegistry();
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const service = new RunOrchestrationService(config, repository, {
      hostKindResolver: async () => ({ hostKind: "server", hostId: SERVER_HOST, workspaceLocationId: null }),
      hostCli: { connectionRegistry: registry },
    });
    const input = { run_id: runId, space_id: SPACE, worker_id: "new-worker", job_id: job.id, command_source: "job" as const };
    // Offline recovery retains the logical/physical state and releases its lock.
    await expect(service.executeRun(input)).rejects.toMatchObject({ name: "JobDeferredError" });
    expect((await repository.getRun(SPACE, runId))?.status).toBe(status);
    const frames: Array<{ type: string; run_id?: string; launch_id?: string }> = [];
    let sent!: () => void;
    const stopSent = new Promise<void>(resolve => { sent = resolve; });
    registry.registerConnection(SERVER_HOST, { send(frame) { frames.push(frame); if (frames.length === 2) sent(); }, close() {} });
    // The stop that found no Host is handed over as it returns; the recovery asks again and waits for the answer.
    const stop = { type: "terminate", run_id: runId, launch_id: launchId, force: true };
    expect(frames).toEqual([stop]);
    const recovery = service.executeRun(input);
    await stopSent;
    expect(frames).toEqual([stop, stop]);
    expect((await repository.getRun(SPACE, runId))?.status).toBe(status);
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.ended_at).toBeNull();
    registry.receiveComplete(SERVER_HOST, runId, { exit_code: 1, timed_out: false, error: null }, launchId);
    await expect(recovery).resolves.toMatchObject({ status: status === "cancelling" ? "cancelled" : "orphaned" });
    expect((await repository.getRun(SPACE, runId))?.error_json).toMatchObject({
      error_code: status === "cancelling" ? "run_cancelled" : EXECUTION_CONTROLLER_LOST,
    });
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe(status === "cancelling" ? "cancelled" : "orphaned");
    if (status === "running") {
      expect(await interruptedUsage(db.pool, attempt)).toBe("recorded");
      expect((await db.pool.query("SELECT total_tokens,metadata_json FROM token_usage_events WHERE run_id=$1",[runId])).rows)
        .toEqual([{total_tokens:25,metadata_json:expect.objectContaining({cli_usage:expect.objectContaining({usage_scope:"unknown"})})}]);
    }
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool));
    await finalizer.finalize(runId, SPACE);
    expect((await repository.getRun(SPACE, runId))?.status).toBe(status === "cancelling" ? "cancelled" : "queued");
    expect((await repository.listRunAttempts(SPACE, runId)).length).toBe(status === "cancelling" ? 1 : 2);
    if (status === "running") {
      const retried = (await repository.getRun(SPACE, runId))!;
      expect(hostThreadDispatchInputs(retried).resume_session_id).toBe("lost-session");
      expect(retried.model_override_json).toMatchObject({ host_thread: { interrupted: { started_session: true, reason: EXECUTION_CONTROLLER_LOST, context_window: { used: 90_000, size: 1_000_000 } } } });
    }
  });

  it("does not settle or unlock a successor admitted while recovery waits for the old Host attempt", async () => {
    const runId = await seedRun({ max_attempts: 2 });
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    const launchId = randomUUID();
    await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: launchId });
    const registry = new HostConnectionRegistry();
    let sent!: () => void;
    const stopSent = new Promise<void>(resolve => { sent = resolve; });
    registry.registerConnection(SERVER_HOST, { send() { sent(); }, close() {} });
    const service = new RunOrchestrationService(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), repository, {
      hostKindResolver: async () => ({ hostKind: "server", hostId: SERVER_HOST, workspaceLocationId: null }),
      hostCli: { connectionRegistry: registry },
    });
    const recovery = service.executeRun({ run_id: runId, space_id: SPACE, worker_id: "recovery", command_source: "job" });
    await stopSent;
    // The previous worker reports concurrently, and its Supervisor admits attempt 2.
    await repository.publishRunTerminal({ run_id: runId, space_id: SPACE, status: "failed",
      error_json: { error_code: "adapter_runtime_error" }, completed_at: new Date().toISOString() });
    await new PostRunFinalizationService(repository, undefined, undefined, undefined, undefined, new PgRunSupervisor(db.pool)).finalize(runId, SPACE);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    expect(await repository.tryAcquireExecutionLock({ run_id: runId, worker_id: "successor" })).toBe(true);
    registry.receiveComplete(SERVER_HOST, runId, { exit_code: 1, timed_out: false, error: null }, launchId);
    await expect(recovery).resolves.toMatchObject({ skipped: true, skip_reason: "interrupted_attempt_already_settled" });
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("running");
    expect((await db.pool.query("SELECT worker_id FROM run_execution_locks WHERE run_id=$1", [runId])).rows).toEqual([{ worker_id: "successor" }]);
    expect((await db.pool.query(
      "SELECT event_type FROM run_events WHERE run_id=$1 AND attempt_number=2",
      [runId],
    )).rows).toEqual([]);
  });

  it("refuses a busy finalization without blocking an unrelated Run", async () => {
    const repository = new PgRunRepository(db.pool);
    const [first, second] = await Promise.all([seedRun(), seedRun()]);
    for (const id of [first, second]) await repository.markRunTerminal({ run_id: id, space_id: SPACE, status: "cancelled", completed_at: new Date().toISOString() });
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const owner = new PostRunFinalizationService(repository, undefined, undefined, undefined, {
      reconcilers: () => [{ key: "blocked_projection", settle: async () => { entered(); await blocked; } }],
    }).finalize(first, SPACE);
    await ready;
    try {
      await expect(new PostRunFinalizationService(repository).finalize(first, SPACE))
        .rejects.toMatchObject({ code: "finalization_in_progress" });
      await expect(new PostRunFinalizationService(repository).finalize(second, SPACE))
        .resolves.toMatchObject({ run_id: second });
    } finally {
      release();
      await owner;
    }
  });

  it("recovers durable cancellation intent without assuming a missing local process has exited", async () => {
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
    await repository.bindAttemptLaunch({ space_id: SPACE, run_id: runId, launch_id: randomUUID() });
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const service = new RunOrchestrationService(config, repository, {
      hostKindResolver: async () => ({ hostKind: "server", hostId: SERVER_HOST, workspaceLocationId: null }),
      hostCli: { connectionRegistry: new HostConnectionRegistry() },
    });
    await expect(service.cancelRun({ space_id: SPACE, run_id: runId, requested_by_user_id: USER }))
      .resolves.toMatchObject({ status: "cancelling", error_code: "cancel_confirmation_timeout" });
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.ended_at).toBeNull();
    const recovery = new RunRecoveryService(config, repository);
    await recovery.recover();
    await recovery.recover();
    expect((await db.pool.query("SELECT job_type, status FROM jobs WHERE payload_json->>'run_id'=$1", [runId])).rows)
      .toEqual([{ job_type: RUN_CANCELLATION_RECONCILE_JOB, status: "pending" }]);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("cancelling");
    expect(await repository.listRunFinalizations(SPACE, runId)).toHaveLength(0);
  });

  it("does not wait on its own finalization lock when a domain reconciler cancels the same Run", async () => {
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    await repository.markRunTerminal({ run_id: runId, space_id: SPACE, status: "cancelled", completed_at: new Date().toISOString() });
    let nested = 0;
    const finalizer = new PostRunFinalizationService(repository, undefined, undefined, undefined, {
      reconcilers: () => [{ key: "domain_cleanup", settle: async () => {
        nested += 1;
        // A separately constructed finalizer contends for the same DB owner.
        await expect(new PostRunFinalizationService(new PgRunRepository(db.pool)).finalize(runId, SPACE))
          .rejects.toMatchObject({ code: "finalization_in_progress" });
      } }],
    });
    const finished = await finalizer.finalize(runId, SPACE);
    expect(nested).toBe(1);
    expect((await repository.getLatestRunFinalization(SPACE, runId))?.settled_at).toBeTruthy();
    expect(finished.id).toBeTruthy();
    // The DB owner is released after completion, allowing later replay.
    await expect(finalizer.finalize(runId, SPACE)).resolves.toMatchObject({ id: finished.id });
  });

  it("marks lost executions orphaned during startup recovery", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: startedAt });
    expect(await repository.tryAcquireExecutionLock({
      run_id: runId,
      worker_id: "lost-worker",
      job_id: null,
    })).toBe(true);
    await insertProposalRow(db.pool, {
      spaceId: SPACE,
      createdByRunId: runId,
      createdByAgentId: AGENT,
      createdByUserId: USER,
      proposalType: "memory_create",
      title: "Staged output",
      payload: { content: "staged" },
      rationale: "Recovery fixture",
      visibility: "space_shared",
      status: "staged",
    });
    await insertProposalRow(db.pool, {
      spaceId: SPACE,
      createdByRunId: runId,
      createdByAgentId: AGENT,
      createdByUserId: USER,
      proposalType: "memory_create",
      title: "Promoted before crash",
      payload: { content: "pending" },
      rationale: "Recovery fixture",
      visibility: "space_shared",
      status: "pending",
    });
    expect(await listRunProposalSummaries(db.pool, SPACE, runId, USER)).toEqual([]);
    await db.pool.query(
      `UPDATE runs SET started_at = $3, updated_at = $3 WHERE space_id = $1 AND id = $2`,
      [SPACE, runId, startedAt],
    );
    const recovered = await repository.recoverStaleRuns(60, new Date());
    expect(recovered).toBe(1);
    expect((await db.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM run_execution_locks WHERE run_id = $1",
      [runId],
    )).rows[0]?.count).toBe("0");
    expect(await repository.tryAcquireExecutionLock({
      run_id: runId,
      worker_id: "retry-worker",
      job_id: null,
    })).toBe(true);
    await repository.releaseExecutionLock(runId);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("orphaned");
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("orphaned");
    expect((await listRunProposalSummaries(db.pool, SPACE, runId, USER)).map((proposal) =>
      proposal.status
    )).toEqual(["rejected", "rejected"]);
  });

  it("marks a stale cancelling run cancelled instead of retryable orphaned", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const runId = await seedRun();
    const repository = new PgRunRepository(db.pool);
    const startedAt = new Date(Date.now() - 120_000).toISOString();
    await repository.markRunRunning({ run_id: runId, space_id: SPACE, started_at: startedAt });
    await repository.markRunCancelling({
      run_id: runId,
      space_id: SPACE,
      requested_at: new Date().toISOString(),
      requested_by_user_id: USER,
    });
    await db.pool.query(
      `UPDATE runs SET started_at = $3, updated_at = $3 WHERE space_id = $1 AND id = $2`,
      [SPACE, runId, startedAt],
    );
    expect(await repository.recoverStaleRuns(60, new Date())).toBe(1);
    expect((await repository.getRun(SPACE, runId))?.status).toBe("cancelled");
    expect((await repository.getLatestRunAttempt(SPACE, runId))?.status).toBe("cancelled");
    expect(await repository.listOrphanedRunIds()).toEqual([]);
  });

  it("keeps finalized orphaned Runs out of the startup orphan sweep", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repository = new PgRunRepository(db.pool);
    const finalized = await seedRun();
    const fresh = await seedRun();
    for (const [runId, age] of [[finalized, "2 hours"], [fresh, "1 minute"]] as const) {
      await db.pool.query(
        `UPDATE runs SET status = 'orphaned', error_json = '{"error_code":"orphaned"}'::jsonb,
                created_at = now() - $3::interval, updated_at = now() - $3::interval
          WHERE space_id = $1 AND id = $2`,
        [SPACE, runId, age],
      );
    }
    // A chat or fail-fast Run the supervisor leaves orphaned stays that way
    // after its finalization. Do not let that backlog fill the page. A
    // newly orphaned Task Run would never reach finalization.
    await db.pool.query(
      `INSERT INTO run_finalizations (id, space_id, run_id, attempt_number, status, finalized_at, created_at)
       VALUES ($1, $2, $3, 1, 'completed', now(), now())`,
      [randomUUID(), SPACE, finalized],
    );
    expect(await repository.listOrphanedRunIds(1)).toEqual([expect.objectContaining({ id: fresh, space_id: SPACE })]);

    // A later attempt orphaned again has not been finalized.
    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, created_at, updated_at)
       VALUES ($1, $2, $3, 2, 'orphaned', now(), now())`,
      [randomUUID(), SPACE, finalized],
    );
    const [first] = await repository.listOrphanedRunIds(1);
    expect(first).toMatchObject({ id: finalized, space_id: SPACE });
    expect(await repository.listOrphanedRunIds(1, first!)).toEqual([expect.objectContaining({ id: fresh, space_id: SPACE })]);
  });
});

async function seedRun(contract: {
  max_runs?: number;
  max_attempts?: number;
  max_cost?: number;
  trigger_origin?: "manual" | "job" | "system";
  policy_context_json?: Record<string, unknown>;
  model_override_json?: Record<string, unknown>;
} = {}): Promise<string> {
  const runId = randomUUID();
  const now = new Date().toISOString();
  await db.pool.query(
    `INSERT INTO runs (
       id, space_id, agent_id, agent_version_id, runtime_profile_id,
       project_id, project_folder_id,
       run_type, trigger_origin, status, mode,
       runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json,
       instructed_by_user_id, owner_user_id,
       required_sandbox_level, contract_snapshot_json, model_override_json,
       created_at, updated_at
     , execution_kind) VALUES ($1, $2, $3, $4, $5, $6, $7, 'agent', $9, 'queued', 'live',
       'default', 'opencode', $10::jsonb, $8, $8, 'none', $11::jsonb, $12::jsonb, $13, $13, 'agent')`,
    [
      runId,
      SPACE,
      AGENT,
      VERSION,
      PROFILE,
      PROJECT,
      PROJECT_FOLDER,
      USER,
      contract.trigger_origin ?? "manual",
      JSON.stringify({
        id: PROFILE,
        runtime_key: "opencode",
        backend_mode: "model_provider",
        model_provider_id: PROVIDER,
        model_name: "test-model",
        runtime_config_json: {},
        runtime_policy_json: {},
      }),
      JSON.stringify({
        contract_version: "run_contract.v1",
        // Supervisor signals are targeted only for runs with an evolvable
        // source.  Use a task source here so the test exercises that path.
        source: { kind: "task", id: "supervisor-test-task" },
        max_runs: contract.max_runs ?? null,
        max_attempts: contract.max_attempts ?? null,
        max_cost: contract.max_cost ?? null,
        policy_context_json: contract.policy_context_json ?? null,
      }),
      JSON.stringify(contract.model_override_json ?? {}),
      now,
    ],
  );
  return runId;
}
