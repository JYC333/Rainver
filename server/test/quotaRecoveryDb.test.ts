import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { conversationAutoContinueAllowed, saveConversationModelSwitch, conversationModelSwitchAllowed } from "../src/modules/sessions/conversationQuotaPolicy.js";
import { conversationTurnTaken } from "../src/modules/sessions/conversationRuntimeSessionRepository.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedConversationMessages, seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { PgRunRepository, type AgentRunRecord } from "../src/modules/runs/repository.js";
import { executeRemoteHostCliAdapter, NO_PROVIDER_BINDINGS } from "../src/modules/runs/remoteHostCliAdapter.js";
import { semanticFailureErrorJson, terminalStatusFromAdapter } from "../src/modules/runs/orchestrationResults.js";
import { acpAgentRuntimeAdapterSpec } from "../src/modules/acpAgents/service.js";
import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";
import { PgRunSupervisor } from "../src/modules/runs/supervisor.js";
import { EXECUTION_CONTROLLER_LOST, SUBSCRIPTION_QUOTA_EXHAUSTED } from "../src/modules/runs/retryPolicy.js";
import type { InterruptionReason } from "../src/modules/runs/runInterruption.js";
import { admitAgentOriginRun, conversationQuota, continueHeldRuns, enqueueWhenTurnFree, releaseHeldRuns } from "../src/modules/rooms/quotaGate.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { prepareQuotaRecovery, updateQuotaRecovery } from "../src/modules/rooms/quotaRecovery.js";
import { liveQuotaSource } from "../src/modules/rooms/subscriptionLogins.js";
import { withDbTransaction } from "../src/modules/routeUtils/common.js";
import { hostThreadDispatchInputs } from "../src/modules/hosts/threadDispatchInputs.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { networkedResumeVerdict } from "../src/modules/runs/sensitiveRuntimeProfile.js";
import { loadRunTurn } from "../src/modules/runs/turnReadModel.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { __setRunsIdentityForTests } from "../src/modules/runs/routes.js";
import type { FastifyInstance } from "fastify";

const db = useTestDatabase(import.meta.filename);
const SPACE = randomUUID(), USER = randomUUID(), PROJECT = randomUUID(), AGENT = randomUUID(), VERSION = randomUUID();
const RUN = randomUUID(), HOST = randomUUID(), THREAD = randomUUID(), SESSION = randomUUID(), TASK = randomUUID();
let app: FastifyInstance | undefined;
beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "machines"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: USER, project: PROJECT });
  await seedServerHost(db.pool, { id: HOST });
  await seedRun(db.pool, { id: RUN, space: SPACE, owner: USER, agent: AGENT, version: VERSION });
  await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, agent_id, project_id, status, created_at, updated_at)
    VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [SESSION, SPACE, USER, AGENT, PROJECT]);
  await db.pool.query(`INSERT INTO tasks (id, space_id, project_id, title, status, owner_user_id, visibility, created_at, updated_at)
    VALUES ($1,$2,$3,'Continue work','in_progress',$4,'space_shared',now(),now())`, [TASK, SPACE, PROJECT, USER]);
  await db.pool.query(`INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
    container_kind, runtime_key, runtime_installation, dispatch_lock_id, created_by_user_id, created_at, updated_at)
    VALUES ($1,$2,$3,'managed',$4,$5,'conversation','claude_code','managed:1.0.0',$6,$7,now(),now())`,
  [THREAD, SPACE, HOST, SESSION, AGENT, RUN, USER]);
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key = 'claude_code', backend_mode = 'runtime_native', model_provider_id = NULL WHERE agent_id = $1`, [AGENT]);
  const reset = Math.floor((Date.now() + 3600_000) / 1000);
  await db.pool.query(`UPDATE runs SET status = 'failed', runtime_key = 'claude_code', model_provider_id = NULL,
    instructed_by_user_id = $2, project_id = $3, session_id = $4, host_task_thread_id = $5,
    runtime_profile_snapshot_json = runtime_profile_snapshot_json || '{"runtime_key":"claude_code","backend_mode":"runtime_native","model_provider_id":null}'::jsonb,
    contract_snapshot_json = $6::jsonb, error_json = $7::jsonb, error_message = $8, started_at = now(), ended_at = now() WHERE id = $1`,
  [RUN, USER, PROJECT, SESSION, THREAD, JSON.stringify({ source: { kind: "direct", id: null }, max_attempts: 2 }),
    JSON.stringify({ error_code: SUBSCRIPTION_QUOTA_EXHAUSTED }), `Claude AI usage limit reached|${reset}`]);
  await db.pool.query(`INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, error_code, started_at, ended_at, created_at, updated_at)
    VALUES ($1,$2,$3,1,'failed',$4,now(),now(),now(),now())`, [randomUUID(), SPACE, RUN, SUBSCRIPTION_QUOTA_EXHAUSTED]);
});
afterEach(async () => { __setRunsIdentityForTests(null); __setAuthIdentityForTests(null); await app?.close(); app = undefined; });

async function supervise() {
  const repository = new PgRunRepository(db.pool);
  const run = (await repository.getRun(SPACE, RUN))!;
  const attempt = await repository.getLatestRunAttempt(SPACE, RUN);
  return new PgRunSupervisor(db.pool).supervise({ run, attempt_number: attempt?.attempt_number ?? 1,
    evaluation: { outcome_status: "failed", failure_reason_code: SUBSCRIPTION_QUOTA_EXHAUSTED } });
}
async function marker() {
  return (await db.pool.query(`SELECT output_json->'waiting_for_quota' AS marker FROM runs WHERE id = $1`, [RUN])).rows[0]!.marker;
}
async function automatic() {
  await db.pool.query(`UPDATE runs SET contract_snapshot_json = jsonb_set(contract_snapshot_json, '{source}', $2::jsonb) WHERE id = $1`,
    [RUN, JSON.stringify({ kind: "task", id: TASK })]);
  await supervise();
  return marker();
}
const emptyQuota = { read: async () => ({ window: null, checked_at: null }) };
async function jobs() {
  return (await db.pool.query(`SELECT * FROM jobs WHERE job_type = 'agent_run' AND payload_json->>'run_id' = $1`, [RUN])).rows;
}

/** Fake only the external ACP process; failure persistence and recovery use real PostgreSQL. */
async function persistAcpResult(runtime: string, promptFrames: Record<string, unknown>[], options: {
  timeZone?: string;
  beforeResume?: Record<string, unknown>[];
} = {}) {
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key = $2 WHERE agent_id = $1`, [AGENT, runtime]);
  await db.pool.query(`UPDATE host_threads SET runtime_key = $2 WHERE id = $1`, [THREAD, runtime]);
  await db.pool.query(`UPDATE runs SET runtime_key = $2::text,
    status = 'running', ended_at = NULL,
    runtime_profile_snapshot_json = runtime_profile_snapshot_json || jsonb_build_object('runtime_key', $2::text) WHERE id = $1`, [RUN, runtime]);
  await db.pool.query(`UPDATE run_attempts SET status='running', ended_at=NULL WHERE run_id=$1`, [RUN]);
  const repository = new PgRunRepository(db.pool);
  const run = (await repository.getRun(SPACE, RUN)) as AgentRunRecord;
  const result = await executeRemoteHostCliAdapter({
    run, prompt: "continue", model: null, resume_session_id: options.beforeResume ? "native-session" : null,
  }, HOST, null, {
    bindings: NO_PROVIDER_BINDINGS,
    executor: { async runCommand(input) {
      const controller = input.stdio_controller!;
      const requests: Record<string, unknown>[] = [];
      const send = (message: Record<string, unknown>) => { requests.push(message); };
      const close = () => {};
      const respond = async (method: string, reply: Record<string, unknown>) => {
        const request = requests.find((message) => message.method === method);
        expect(request, `ACP request ${method}`).toBeDefined();
        await controller.receive({ jsonrpc: "2.0", ...reply, id: request!.id }, send, close);
      };
      controller.start(send);
      await respond("initialize", { result: { protocolVersion: 1 } });
      for (const frame of options.beforeResume ?? []) await controller.receive({ jsonrpc: "2.0", ...frame }, send, close);
      const configOptions = runtime === "claude_code" ? [{
        id: "model", name: "Model", type: "select", category: "model",
        currentValue: "opus", options: [{ value: "opus", name: "Opus" }],
      }] : [];
      const sessionMethod = requests.find((message) => typeof message.method === "string" && /^session\/(new|load|resume)$/.test(message.method))?.method;
      expect(sessionMethod).toBeDefined();
      await respond(String(sessionMethod), { result: { sessionId: "native-session", configOptions } });
      for (const frame of promptFrames) {
        if ("id" in frame) await respond("session/prompt", frame);
        else await controller.receive({ jsonrpc: "2.0", ...frame }, send, close);
      }
      return { returncode: 0, stdout: "", stderr: "", timed_out: false, time_zone: options.timeZone };
    } },
  });
  expect(await repository.publishRunTerminal({ run_id: RUN, space_id: SPACE, status: terminalStatusFromAdapter(result),
    error_json: semanticFailureErrorJson(result, null), completed_at: new Date().toISOString(), exit_code: result.exit_code,
  })).not.toBeNull();
  return result;
}

function persistAcpRefusal(runtime: string, data: unknown, timeZone?: string) {
  return persistAcpResult(runtime, [{ id: 4, error: { code: -32603, message: "Internal error", data } }], { timeZone });
}

describe("interrupted quota recovery", () => {
  it.for(["codex_cli", "claude_code"] as const)("parks a real-shaped %s wrapped refusal and schedules exactly one later attempt", async (runtime, ctx) => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    const data = runtime === "codex_cli"
      ? { message: "You’ve hit your usage limit.", codexErrorInfo: "usageLimitExceeded", additionalDetails: JSON.stringify({ error: { resets_at: reset } }) }
      : { details: `Claude AI usage limit reached|${reset}` };
    const result = await persistAcpRefusal(runtime, data);
    expect(result.error_code).toBe(SUBSCRIPTION_QUOTA_EXHAUSTED);
    expect(result.error_message).toContain(runtime === "codex_cli" ? "usage limit" : "usage limit reached");
    const held = await automatic();
    expect(held.resets_at).toBe(new Date(reset * 1000).toISOString());
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota })).toBe(0);
    const results = await Promise.all([0, 1].map(() => releaseHeldRuns(db.pool, {
      source: emptyQuota, now: new Date(reset * 1000 + 1000),
    })));
    expect(results.reduce((a, b) => a + b)).toBe(1);
    expect(await jobs()).toHaveLength(1);
    const evidence = (await db.pool.query(`SELECT error_code, error_json FROM run_attempts WHERE run_id=$1 AND attempt_number=1`, [RUN])).rows[0];
    expect(evidence).toMatchObject({ error_code: SUBSCRIPTION_QUOTA_EXHAUSTED,
      error_json: { runtime_failure: { category: "quota", resets_at: new Date(reset * 1000).toISOString(), phase: "prompt", phase_elapsed_ms: expect.any(Number) },
        runtime_target: { host_id: HOST, runtime_key: runtime, installation: expect.any(String), backend_mode: "runtime_native" } } });
  });

  it("uses the executing Host's local clock for a Codex reset and persists it for the scheduler", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = new Date(Math.floor((Date.now() + 3600_000) / 60_000) * 60_000);
    const time = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Tokyo", hour: "numeric", minute: "2-digit", hour12: true }).format(reset);
    await persistAcpRefusal("codex_cli", { codexErrorInfo: "usageLimitExceeded", message: `You’ve hit your usage limit. Try again at ${time}.` }, "Asia/Tokyo");
    const held = await automatic();
    expect(held.resets_at).toBe(reset.toISOString());
    expect(held.recovery.next_check_at).toBe(reset.toISOString());
  });

  it("keeps the refusal's own reset after the Supervisor requeued the Run", async ctx => {
    if (!db.available) return ctx.skip();
    const reset = Math.floor((Date.now() + 3600_000) / 1000);
    await persistAcpRefusal("claude_code", { details: `Claude AI usage limit reached|${reset}` });
    const held = await automatic();
    expect(held.resets_at).toBe(new Date(reset * 1000).toISOString());
    // The Supervisor requeued the Run: its own error says only that a retry
    // was scheduled, and the refusal now lives on the attempt alone.
    expect((await db.pool.query(`SELECT error_json FROM runs WHERE id = $1`, [RUN])).rows[0]!.error_json)
      .toMatchObject({ error_code: "supervisor_retry_scheduled" });
    expect((await db.pool.query(`SELECT error_json FROM run_attempts WHERE run_id = $1 AND attempt_number = 1`, [RUN])).rows[0]!.error_json)
      .toMatchObject({ runtime_failure: { category: "quota", resets_at: new Date(reset * 1000).toISOString() } });
    // The login's reading still says the account is refused, and still names
    // the reset the refusal named.
    const reading = await liveQuotaSource(null).read(db.pool, {
      host_id: HOST, host_name: "Server", runtime_key: "claude_code", installation: "managed:1.0.0",
    });
    expect(reading).toMatchObject({ refusal: true, window: { utilization: 100, resets_at: new Date(reset * 1000).toISOString() } });
    // And the Run waits for that reset, not for a whole session window later.
    expect((await marker()).recovery?.refusal_resets_at).toBe(new Date(reset * 1000).toISOString());
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(reset * 1000 - 1000) })).toBe(0);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(reset * 1000 + 1000) })).toBe(1);
  });

  it("does not schedule a quota wake-up for a wrapped authentication failure", async ctx => {
    if (!db.available) return ctx.skip();
    const result = await persistAcpRefusal("codex_cli", { codexErrorInfo: "unauthorized", message: "Please sign in again." });
    expect(result.error_code).toBe("runtime_auth_required");
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    await new PgRunSupervisor(db.pool).supervise({ run, attempt_number: 1,
      evaluation: { outcome_status: "failed", failure_reason_code: result.error_code! } });
    expect(await marker()).toBeNull();
    expect(await jobs()).toHaveLength(0);
  });

  it("parks an ordinary chat with an explicit choice and preserves attempt evidence", async ctx => {
    if (!db.available) return ctx.skip();
    expect(await supervise()).toMatchObject({ decision: "retry_same_route" });
    expect(await marker()).toMatchObject({ recovery: { auto_continue: false, pause_reason: "user" } });
    expect(await jobs()).toHaveLength(0);
    expect((await db.pool.query(`SELECT dispatch_lock_id FROM host_threads WHERE id = $1`, [THREAD])).rows[0]!.dispatch_lock_id).toBeNull();
    expect((await db.pool.query(`SELECT attempt_number, status FROM run_attempts WHERE run_id = $1 ORDER BY attempt_number`, [RUN])).rows)
      .toEqual([{ attempt_number: 1, status: "failed" }, { attempt_number: 2, status: "queued" }]);
    expect(await supervise()).toBeNull();
    expect(await loadRunTurn(db.pool, { spaceId: SPACE, runId: RUN })).toMatchObject({ state: "blocked", blocked_on: "quota" });
    expect(await new PgRunRepository(db.pool).markRunRunning({ space_id: SPACE, run_id: RUN, started_at: new Date().toISOString() })).toBeNull();
    // Held for quota, not refused: its executor skips it and leaves it queued.
    expect(await new PgRunRepository(db.pool).claimRunExecution({ space_id: SPACE, run_id: RUN, started_at: new Date().toISOString() }))
      .toEqual({ outcome: "not_claimed", reason: "waiting_for_quota", status: "queued" });
  });

  it("waits for the reset and admits exactly one successor under concurrent scheduler passes", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    expect(held.recovery.auto_continue).toBe(true);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota })).toBe(0);
    const now = new Date(Date.parse(held.resets_at) + 1000);
    const results = await Promise.all([releaseHeldRuns(db.pool, { source: emptyQuota, now }), releaseHeldRuns(db.pool, { source: emptyQuota, now })]);
    expect(results.reduce((a, b) => a + b)).toBe(1);
    expect(await marker()).toBeNull();
    expect(await jobs()).toHaveLength(1);
    expect((await jobs())[0]!.payload_json).toMatchObject({ run_id: RUN, supervisor_attempt: 2 });
  });

  it("queues a successor while the failed attempt's job is still finishing", async ctx => {
    if (!db.available) return ctx.skip();
    const previous = await new PgJobQueueRepository(db.pool).enqueue({ job_type: "agent_run", space_id: SPACE,
      user_id: USER, agent_id: AGENT, payload: { run_id: RUN } });
    await db.pool.query(`UPDATE jobs SET status = 'running' WHERE id = $1`, [previous.id]);
    await db.pool.query(`UPDATE runs SET model_override_json = COALESCE(model_override_json, '{}'::jsonb)
      || '{"chat_turn":{"schema_version":"chat_turn.v1"}}'::jsonb WHERE id=$1`, [RUN]);
    const held = await automatic();
    expect(await conversationTurnTaken(db.pool, SPACE, SESSION)).toBe(false);
    const now = new Date(Date.parse(held.resets_at) + 1000);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now })).toBe(1);
    // The finishing job has already executed its physical attempt. Reusing
    // it would clear the hold without leaving any worker to run the successor.
    await db.pool.query(`UPDATE jobs SET status = 'completed' WHERE id = $1`, [previous.id]);
    expect((await jobs()).filter(job => job.status === "pending")).toEqual([
      expect.objectContaining({ payload_json: { run_id: RUN, supervisor_attempt: 2 } }),
    ]);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now })).toBe(0);
  });

  it("honors a later CLI refusal on the account after the interrupted attempt's reset", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const refusedAt = new Date(Date.parse(held.resets_at) + 1000).toISOString();
    const laterRun = randomUUID();
    await db.pool.query(`INSERT INTO runs (id, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json,
      runtime_profile_selection_source, run_type, trigger_origin, status, mode, runtime_key, owner_user_id, execution_kind,
      host_task_thread_id, session_id, error_json, ended_at, created_at, updated_at)
      SELECT $1, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json,
      runtime_profile_selection_source, run_type, trigger_origin, 'failed', mode, runtime_key, owner_user_id, execution_kind,
      host_task_thread_id, session_id, $3::jsonb, $4::timestamptz, $4::timestamptz, $4::timestamptz
      FROM runs WHERE id = $2`, [laterRun, RUN, JSON.stringify({ error_code: SUBSCRIPTION_QUOTA_EXHAUSTED }), refusedAt]);
    const now = new Date(Date.parse(refusedAt) + 1000);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(0);
    expect(await jobs()).toHaveLength(0);
    expect(await marker()).toMatchObject({ resets_at: new Date(Date.parse(refusedAt) + 5 * 3600_000).toISOString(),
      recovery: { auto_continue: true } });
  });

  it("persists cancel across new scheduler instances and never probes a disabled recovery", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, false));
    const source = { read: async () => { throw new Error("Cancelled recovery must not probe"); } };
    expect(await releaseHeldRuns(db.pool, { source, now: new Date(Date.parse(held.resets_at) + 1000) })).toBe(0);
    expect(await jobs()).toHaveLength(0);
    expect(await marker()).toMatchObject({ recovery: { auto_continue: false, pause_reason: "user" } });
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(Date.parse(held.resets_at) + 2000)));
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.parse(held.resets_at) + 3000) })).toBe(1);
    await expect(withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, false))).rejects.toMatchObject({ statusCode: 409 });
  });

  it("never acknowledges cancellation while concurrently admitting its successor", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const now = new Date(Date.parse(held.resets_at) + 1000);
    const [cancel, release] = await Promise.allSettled([
      withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, false)),
      releaseHeldRuns(db.pool, { source: emptyQuota, now }),
    ]);
    expect(release.status).toBe("fulfilled");
    if (cancel.status === "fulfilled") {
      expect(cancel.value.auto_continue).toBe(false);
      expect(await jobs()).toHaveLength(0);
    } else {
      expect(cancel.reason).toMatchObject({ statusCode: 409 });
      expect(await jobs()).toHaveLength(1);
    }
  });

  it("keeps an unknown reset waiting until a newer readable quota says capacity is available", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`UPDATE runs SET error_message = 'You''ve hit your session limit' WHERE id = $1`, [RUN]);
    const held = await automatic();
    expect(held.resets_at).toBeNull();
    const now = new Date(Date.parse(held.recovery.next_check_at) + 1000);
    const stale = { read: async () => ({ window: { kind: "session" as const, utilization: 1, resets_at: null }, checked_at: new Date(Date.parse(held.recovery.refused_at) - 1000).toISOString() }) };
    expect(await releaseHeldRuns(db.pool, { source: stale, now })).toBe(0);
    const next = new Date(now.getTime() + 16 * 60_000);
    const fresh = { read: async () => ({ window: { kind: "session" as const, utilization: 1, resets_at: null }, checked_at: next.toISOString() }) };
    expect(await releaseHeldRuns(db.pool, { source: fresh, now: next })).toBe(1);
  });

  it("keeps Cursor billing-cycle display and cached clocks after a refusal", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query("UPDATE host_threads SET runtime_key = 'acp_cursor' WHERE id = $1", [THREAD]);
    await db.pool.query("UPDATE runs SET runtime_key = 'acp_cursor', error_message = 'Model quota exhausted' WHERE id = $1", [RUN]);
    const login = { host_id: HOST, host_name: "Server", runtime_key: "acp_cursor", installation: "managed:1.0.0" };
    const source = liveQuotaSource(null);
    expect(await source.read(db.pool, login)).toEqual({ window: null, checked_at: null });

    const checkedAt = new Date(Date.now() - 120_000).toISOString();
    const measuredAt = new Date(Date.now() - 180_000).toISOString();
    const resets = `Resets ${new Date(Date.now() + 14 * 86400_000).toISOString()}`;
    await db.pool.query(
      `INSERT INTO host_runtime_usage (host_id, runtime_key, installation, quota_json, checked_at)
       VALUES ($1, $2, $3, $4::jsonb, $5)`,
      [HOST, login.runtime_key, login.installation, JSON.stringify({
        available: true, session_pct: null, session_resets: null, week_pct: null, week_resets: null,
        error: "Cursor quota is temporarily unavailable until the CLI refreshes its expiring or expired access token.",
        windows: [{ id: "cursor_billing_cycle", scope: "account", label: "Billing cycle", used_pct: 42, resets }],
        window_checked_at: { cursor_billing_cycle: measuredAt },
      }), checkedAt],
    );
    expect(await source.read(db.pool, login)).toEqual({ window: null, checked_at: checkedAt });
    const quota = await conversationQuota(db.pool, SPACE, SESSION, USER);
    expect(quota.holds).toEqual([]);
    expect(quota.logins).toHaveLength(1);
    expect(quota.logins[0]).toMatchObject({
      window: null, windows: [], checked_at: checkedAt,
      display_windows: [{ id: "cursor_billing_cycle", label: "Billing cycle", group: "account",
        utilization: 42, resets, checked_at: measuredAt }],
    });
  });

  it("admits Cursor without a quota read and does not park a refusal on that login", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query("UPDATE host_threads SET runtime_key = 'acp_cursor' WHERE id = $1", [THREAD]);
    await db.pool.query("UPDATE runs SET runtime_key = 'acp_cursor' WHERE id = $1", [RUN]);
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    expect(await prepareQuotaRecovery(db.pool, run, 2)).toBeNull();

    // The failed attempt represents a previous vendor refusal on this installation.
    await db.pool.query("UPDATE runs SET status = 'queued', ended_at = NULL WHERE id = $1", [RUN]);
    const source = { read: vi.fn(async () => ({
      window: { kind: "session" as const, utilization: 100, resets_at: null },
      checked_at: new Date().toISOString(),
    })) };
    expect(await withDbTransaction(db.pool, client => admitAgentOriginRun(client, {
      spaceId: SPACE, runId: RUN, source,
      job: { user_id: USER, agent_id: AGENT, project_folder_id: null, payload: { run_id: RUN } },
    }))).toBe("admitted");
    expect(source.read).not.toHaveBeenCalled();
    expect(await marker()).toBeNull();
    expect(await jobs()).toHaveLength(1);
  });

  it("keeps a cancelled continuation paused through FIFO, reserve overrides and an old job", async ctx => {
    if (!db.available) return ctx.skip();
    await automatic();
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, false));
    const held = await marker();
    await new PgJobQueueRepository(db.pool).ensureAgentRunJob({ job_type: "agent_run", space_id: SPACE,
      user_id: USER, agent_id: AGENT, payload: { run_id: RUN } });
    await withDbTransaction(db.pool, async client => {
      expect(await admitAgentOriginRun(client, { spaceId: SPACE, runId: RUN, job: held.job, source: emptyQuota })).toBe("held");
      expect(await enqueueWhenTurnFree(client, { spaceId: SPACE, runId: RUN, job: held.job })).toBe("held");
      expect(await continueHeldRuns(client, { spaceId: SPACE, sessionId: SESSION, userId: USER })).toBe(0);
    });
    expect(await marker()).toMatchObject({ recovery: { auto_continue: false } });
  });

  it("honors a newer full weekly window instead of retrying at an old session reset", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const now = new Date(Date.parse(held.resets_at) + 1000);
    const weekly = new Date(now.getTime() + 86400_000).toISOString();
    const full = { read: async () => ({ window: { kind: "week" as const, utilization: 100, resets_at: weekly }, checked_at: now.toISOString() }) };
    expect(await releaseHeldRuns(db.pool, { source: full, now })).toBe(0);
    expect(await marker()).toMatchObject({ window: "week", resets_at: weekly, recovery: { next_check_at: weekly } });
    expect(await jobs()).toHaveLength(0);
  });

  it("retains the Space's explicitly reserved quota when interrupted work recovers", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    await db.pool.query(`INSERT INTO settings (id, scope_type, scope_id, settings_key, settings_json, created_at, updated_at)
      VALUES ($1,'space',$2,'subscription_quota','{"warn_pct":70,"reserve_pct":85}',now(),now())`, [randomUUID(), SPACE]);
    const now = new Date(Date.parse(held.resets_at) + 1000);
    const reading = { read: async () => ({ window: { kind: "session" as const, utilization: 90, resets_at: new Date(now.getTime() + 3600_000).toISOString() }, checked_at: now.toISOString() }) };
    expect(await releaseHeldRuns(db.pool, { source: reading, now })).toBe(0);
    expect(await jobs()).toHaveLength(0);
  });

  it("keeps another reserved window held after the fuller cached window resets", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const now = new Date(Date.parse(held.recovery.refused_at) + 60_000);
    const expired = new Date(now.getTime() - 1000).toISOString();
    const sessionReset = new Date(now.getTime() + 3600_000).toISOString();
    held.resets_at = expired;
    held.recovery.next_check_at = expired;
    await db.pool.query(`UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota}', $2::jsonb) WHERE id = $1`,
      [RUN, JSON.stringify(held)]);
    await db.pool.query(`INSERT INTO settings (id, scope_type, scope_id, settings_key, settings_json, created_at, updated_at)
      VALUES ($1,'space',$2,'subscription_quota','{"warn_pct":70,"reserve_pct":85}',now(),now())`, [randomUUID(), SPACE]);
    await db.pool.query(`INSERT INTO host_runtime_usage (host_id, runtime_key, installation, quota_json, checked_at)
      VALUES ($1,'claude_code','managed:1.0.0',$2::jsonb,$3::timestamptz)`, [HOST, JSON.stringify({ available: true,
      session_pct: 90, session_resets: sessionReset, week_pct: 100, week_resets: expired, error: null }), now.toISOString()]);
    expect(await releaseHeldRuns(db.pool, { source: liveQuotaSource(null), now })).toBe(0);
    expect(await jobs()).toHaveLength(0);
    expect(await marker()).toMatchObject({ window: "session", resets_at: sessionReset });
  });

  it("resumes beside active work on the same account in another conversation, even when an older version queued it", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const otherSession = randomUUID(), otherThread = randomUUID(), otherRun = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, agent_id, project_id, status, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [otherSession, SPACE, USER, AGENT, PROJECT]);
    await db.pool.query(`INSERT INTO host_threads (id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
      container_kind, runtime_key, runtime_installation, created_by_user_id, created_at, updated_at)
      SELECT $1, space_id, execution_host_id, workspace_mode, $2, agent_id, container_kind, runtime_key, runtime_installation, created_by_user_id, now(), now()
      FROM host_threads WHERE id = $3`, [otherThread, otherSession, THREAD]);
    await db.pool.query(`INSERT INTO runs (id, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json, runtime_profile_selection_source,
      run_type, trigger_origin, status, mode, runtime_key, owner_user_id, execution_kind, host_task_thread_id, session_id, started_at, created_at, updated_at)
      SELECT $1, space_id, agent_id, agent_version_id, runtime_profile_id, runtime_profile_snapshot_json, runtime_profile_selection_source,
      run_type, trigger_origin, 'running', mode, runtime_key, owner_user_id, execution_kind, $2, $3, now(), now(), now() FROM runs WHERE id = $4`,
    [otherRun, otherThread, otherSession, RUN]);
    const now = new Date(Date.parse(held.resets_at) + 1000);
    await db.pool.query(`UPDATE runs SET output_json = jsonb_set(output_json, '{waiting_for_quota,recovery,account_busy}', 'true') WHERE id = $1`, [RUN]);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now })).toBe(1);
    expect(await jobs()).toHaveLength(1);
    expect((await db.pool.query(`SELECT status FROM runs WHERE id = $1`, [otherRun])).rows[0]).toEqual({ status: "running" });
  });

  it("pauses when a new user message arrives and accepts an explicit renewed continuation choice", async ctx => {
    if (!db.available) return ctx.skip();
    const held = await automatic();
    const now = new Date(Date.parse(held.resets_at) + 1000);
    await seedConversationMessages(db.pool, { space: SPACE, session: SESSION, messages: [{ id: randomUUID(), role: "user", userId: USER, content: "Change the task", createdAt: new Date(Date.parse(held.recovery.intent_at) + 1000).toISOString() }] });
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now })).toBe(0);
    expect(await marker()).toMatchObject({ recovery: { auto_continue: false, pause_reason: "conversation_changed" } });
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, now));
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(now.getTime() + 1000) })).toBe(1);
  });

  it.each(["task", "task_edit", "membership", "expiry"])("pauses on changed %s without starting work", async change => {
    if (!db.available) return;
    const held = await automatic();
    let now = new Date(Date.parse(held.resets_at) + 1000);
    if (change === "task") await db.pool.query(`UPDATE tasks SET status = 'done' WHERE id = $1`, [TASK]);
    if (change === "task_edit") await db.pool.query(`UPDATE tasks SET title = 'New goal', updated_at = $2::timestamptz WHERE id = $1`, [TASK, new Date(Date.parse(held.recovery.intent_at) + 1000).toISOString()]);
    if (change === "membership") await db.pool.query(`UPDATE space_memberships SET status = 'revoked' WHERE space_id = $1 AND user_id = $2`, [SPACE, USER]);
    if (change === "expiry") now = new Date(Date.parse(held.recovery.expires_at) + 1000);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now })).toBe(0);
    expect((await marker()).recovery).toMatchObject({ auto_continue: false, pause_reason: change === "expiry" ? "expired" : "authority_changed" });
    expect(await jobs()).toHaveLength(0);
  });

  it("never widens the physical attempt cap", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`UPDATE runs SET contract_snapshot_json = jsonb_set(contract_snapshot_json, '{max_attempts}', '1') WHERE id = $1`, [RUN]);
    expect(await supervise()).toMatchObject({ decision: "human_review" });
    expect(await marker()).toBeNull();
    expect(await jobs()).toHaveLength(0);
  });

  it("authorizes the recovery command, isolates Spaces and reports the admission race", async ctx => {
    if (!db.available) return ctx.skip();
    await automatic();
    app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [runsModule]);
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space: SPACE, user: other, role: "member" });
    const request = () => app!.inject({ method: "PATCH", url: `/api/v1/runs/${RUN}/quota-recovery`, payload: { auto_continue: false }, headers: { "idempotency-key": randomUUID() } });
    __setAuthIdentityForTests({ spaceId: SPACE, userId: other });
    expect((await request()).statusCode).toBe(404);
    __setAuthIdentityForTests({ spaceId: randomUUID(), userId: USER });
    expect((await request()).statusCode).toBe(404);
    __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
    expect((await request()).statusCode).toBe(200);
    expect((await marker()).recovery.auto_continue).toBe(false);
    expect((await app.inject({ method: "PATCH", url: `/api/v1/runs/${RUN}/quota-recovery`, payload: { auto_continue: "false" }, headers: { "idempotency-key": randomUUID() } })).statusCode).toBe(422);
    await db.pool.query(`UPDATE runs SET output_json = output_json - 'waiting_for_quota' WHERE id = $1`, [RUN]);
    const raced = await request();
    expect(raced.statusCode, raced.body).toBe(409);
  });
});

describe("the session an interrupted launch was in", () => {
  const PROFILE_KEY = `agents/${AGENT}/conversation/${SESSION}/claude_code/ambient`;
  const OWN = "own-session", JOINED = "joined-session";
  const run = async () => (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
  const thread = async () => (await new PgHostThreadRepository(db.pool).getById(THREAD))!;
  const host = async () => ((await run()).model_override_json as { host_thread: Record<string, unknown> }).host_thread;

  /** Attempt 1 launched, worked in `session` until the limit, and was recorded before it went terminal. */
  async function interrupt(session = OWN, admitted: string | null = null, reason: InterruptionReason = SUBSCRIPTION_QUOTA_EXHAUSTED) {
    const launch = randomUUID();
    await db.pool.query(`UPDATE runs SET status = 'running', ended_at = NULL,
      contract_snapshot_json = contract_snapshot_json - 'max_attempts',
      model_override_json = COALESCE(model_override_json, '{}'::jsonb) || jsonb_build_object('host_thread', jsonb_build_object('runtime_session_id', $2::text)) WHERE id = $1`, [RUN, admitted]);
    await db.pool.query(`UPDATE run_attempts SET launch_id = $2::text, launch_isolation_json = jsonb_build_object('launch_id', $2::text,
      'host_id', $3::text, 'profile_key', $4::text, 'model_channel', NULL) WHERE run_id = $1`, [RUN, launch, HOST, PROFILE_KEY]);
    await new PgRunRepository(db.pool).recordParkedHostThreadSession({ run_id: RUN, space_id: SPACE, vendor_session_id: session,
      launch_id: launch, interrupted: { reason, context_window: { used: 108_000, size: 1_000_000 } } });
    const status = reason === SUBSCRIPTION_QUOTA_EXHAUSTED ? "failed" : "orphaned";
    await db.pool.query(`UPDATE run_attempts SET status = $2, error_code = $3 WHERE run_id = $1`, [RUN, status, reason]);
    await db.pool.query(`UPDATE runs SET status = $2, ended_at = now(), error_json = $3::jsonb WHERE id = $1`, [RUN, status, JSON.stringify({ error_code: reason })]);
    return launch;
  }
  /** The held Run is ended by the person before its window opens. */
  async function stopWhileWaiting() {
    await db.pool.query(`UPDATE run_attempts SET status = 'cancelled', error_code = 'run_cancelled', ended_at = now() WHERE run_id = $1 AND attempt_number = 2`, [RUN]);
    await db.pool.query(`UPDATE runs SET status = 'cancelled', ended_at = now() WHERE id = $1`, [RUN]);
    return withDbTransaction(db.pool, tx => new PgHostThreadRepository(tx).settleRunOutcome(THREAD,
      { lastRunId: RUN, vendorSessionId: null, sessionReset: false, landed: false, contextWindow: null }));
  }
  async function failSuccessor(code: string) {
    const attempt = (await new PgRunRepository(db.pool).getLatestRunAttempt(SPACE, RUN))!.attempt_number;
    await db.pool.query(`UPDATE run_attempts SET status = 'failed', error_code = $3, ended_at = now() WHERE run_id = $1 AND attempt_number = $2`, [RUN, attempt, code]);
    await db.pool.query(`UPDATE runs SET status = 'failed', output_json = output_json - 'waiting_for_quota', error_json = $2::jsonb, ended_at = now() WHERE id = $1`,
      [RUN, JSON.stringify({ error_code: code })]);
    return new PgRunSupervisor(db.pool).supervise({ run: await run(), attempt_number: attempt,
      evaluation: { outcome_status: "failed", failure_reason_code: code } });
  }

  it("is resumed by the attempt that recovers automatically", async ctx => {
    if (!db.available) return ctx.skip();
    const launch = await interrupt();
    const held = await automatic();
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.parse(held.resets_at) + 1000) })).toBe(1);
    expect(hostThreadDispatchInputs(await run()).resume_session_id).toBe(OWN);
    expect(await host()).toMatchObject({ runtime_session_launch: { launch_id: launch, attempt_id: expect.any(String) } });
    const verdict = (profileKey: string) => networkedResumeVerdict(db.pool, { threadId: THREAD, runId: RUN, vendorSessionId: OWN, profileKey });
    expect(await verdict(PROFILE_KEY)).toBe("resumable");
    expect(await verdict(`${PROFILE_KEY}-other`)).toBe("unconfirmed");
  });

  it("is left to the next turn when the person stops the waiting Run", async ctx => {
    if (!db.available) return ctx.skip();
    const launch = await interrupt();
    await automatic();
    expect(await stopWhileWaiting()).toMatchObject({ outcome_recorded: true });
    expect(await thread()).toMatchObject({ vendor_session_id: OWN, last_run_id: RUN,
      identity_digest: null, context_tokens: 108_000, context_window_tokens: 1_000_000, retired_vendor_session_ids: [] });
    // Bound to the launch that worked in it, not to the attempt that never launched.
    expect((await db.pool.query(`SELECT vendor_session_launch_id AS id FROM host_threads WHERE id = $1`, [THREAD])).rows[0]!.id).toBe(launch);
  });

  it("does not replace a newer turn's session", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt();
    await automatic();
    const newer = randomUUID();
    await seedRun(db.pool, { id: newer, space: SPACE, owner: USER, agent: AGENT, version: VERSION, existingAgent: true,
      now: new Date(Date.now() + 1000).toISOString() });
    await db.pool.query(`UPDATE host_threads SET last_run_id = $2, vendor_session_id = 'newer-session' WHERE id = $1`, [THREAD, newer]);
    expect(await stopWhileWaiting()).toMatchObject({ outcome_recorded: false });
    expect((await thread()).vendor_session_id).toBe("newer-session");
  });

  it("is not taken for the outcome of a later launch that was stopped", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt();
    await automatic();
    await db.pool.query(`UPDATE run_attempts SET launch_id = $2 WHERE run_id = $1 AND attempt_number = 2`, [RUN, randomUUID()]);
    await stopWhileWaiting();
    expect((await thread()).vendor_session_id).toBeNull();
  });

  it.for(["runtime_session_invalid", "runtime_model_handoff_required", "resume_session_unconfirmed", "resume_check_busy"])(
    "gives way to one fresh attempt when it cannot be continued (%s)", async (code, ctx) => {
      if (!db.available) return ctx.skip();
      await interrupt();
      await automatic();
      expect(await failSuccessor(code)).toMatchObject({ decision: "retry_same_route", reason_code: code });
      expect(await run()).toMatchObject({ status: "queued", error_json: { reason_code: SUBSCRIPTION_QUOTA_EXHAUSTED, attempt_number: 3 } });
      expect(await host()).toEqual({ runtime_session_id: null });
      expect(await thread()).toMatchObject({ vendor_session_id: null, retired_vendor_session_ids: [OWN] });
      // The same failure again is an ordinary one: the extra attempt was for the lost session alone.
      expect((await failSuccessor(code))?.decision).not.toBe("retry_same_route");
    });

  it("keeps an explicit attempt cap even when it is lost", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt();
    await db.pool.query(`UPDATE runs SET contract_snapshot_json = contract_snapshot_json || '{"max_attempts":2}'::jsonb WHERE id = $1`, [RUN]);
    await automatic();
    expect(await failSuccessor("resume_session_unconfirmed")).toBeNull();
    expect((await run()).status).toBe("failed");
  });

  it("stays the Run's only choice when the Run had joined it", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt(JOINED, JOINED);
    expect(await host()).toEqual({ runtime_session_id: JOINED,
      interrupted: { started_session: false, context_window: { used: 108_000, size: 1_000_000 }, reason: SUBSCRIPTION_QUOTA_EXHAUSTED } });
    await automatic();
    expect(await failSuccessor("resume_session_unconfirmed")).toBeNull();
    expect(await host()).toMatchObject({ runtime_session_id: JOINED });
  });

  it("is remembered as the Run's own across a second interruption, and forgotten once the Run parks", async ctx => {
    if (!db.available) return ctx.skip();
    const launch = await interrupt();
    await db.pool.query(`UPDATE runs SET status = 'running' WHERE id = $1`, [RUN]);
    const record = (interrupted: boolean, launchId = launch) => new PgRunRepository(db.pool).recordParkedHostThreadSession({ run_id: RUN, space_id: SPACE,
      vendor_session_id: OWN, launch_id: launchId, ...(interrupted ? { interrupted: { reason: EXECUTION_CONTROLLER_LOST, context_window: null } } : {}) });
    // A launch that is not the Run's current one says nothing about it.
    await record(true, randomUUID());
    expect(await host()).toMatchObject({ interrupted: { reason: SUBSCRIPTION_QUOTA_EXHAUSTED } });
    await record(true);
    expect(await host()).toMatchObject({ interrupted: { started_session: true, context_window: null, reason: EXECUTION_CONTROLLER_LOST } });
    await db.pool.query(`UPDATE runs SET status = 'waiting_for_review' WHERE id = $1`, [RUN]);
    await record(false);
    expect(await host()).not.toHaveProperty("interrupted");
  });

  it("gives way to a fresh attempt after a server restart too, told what interrupted it", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt(OWN, null, EXECUTION_CONTROLLER_LOST);
    const supervise = async (code: string, number: number) => new PgRunSupervisor(db.pool).supervise({ run: await run(), attempt_number: number,
      evaluation: { outcome_status: "failed", failure_reason_code: code } });
    expect(await supervise(EXECUTION_CONTROLLER_LOST, 1)).toMatchObject({ decision: "retry_same_route" });
    expect(hostThreadDispatchInputs(await run()).resume_session_id).toBe(OWN);
    expect(await failSuccessor("runtime_session_invalid")).toMatchObject({ decision: "retry_same_route" });
    expect(await run()).toMatchObject({ status: "queued", error_json: { reason_code: EXECUTION_CONTROLLER_LOST } });
    expect(await host()).toEqual({ runtime_session_id: null });
  });

  it("is the thread's session when recovery from restarts ends the Run", async ctx => {
    if (!db.available) return ctx.skip();
    await interrupt(OWN, null, EXECUTION_CONTROLLER_LOST);
    await withDbTransaction(db.pool, tx => new PgHostThreadRepository(tx).settleRunOutcome(THREAD,
      { lastRunId: RUN, vendorSessionId: null, sessionReset: false, landed: false, contextWindow: null }));
    expect(await thread()).toMatchObject({ vendor_session_id: OWN, last_run_id: RUN, context_tokens: 108_000 });
  });
});

describe("explicit native model switching", () => {
  async function advertise(runtime = "claude_code", models = ["opus", "sonnet"]) {
    await db.pool.query(`UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`, [HOST, JSON.stringify({
      installations: { [runtime]: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true,
        options: { config_options: [{ id: "model", name: "Model", category: "model", type: "select", current_value: models[0],
          options: models.map(value => ({ value, name: value, description: null })) }] } }] },
    })]);
    await db.pool.query(`UPDATE runs SET model_override_json = $2::jsonb WHERE id = $1`, [RUN, JSON.stringify({
      runtime_reported_model: models[0],
      acp_session_config: [{ id: "mode", type: "select", category: "mode", value: "safe" }],
    })]);
  }

  async function retainNativeSession(tokens: number | null, window = 32_000) {
    await db.pool.query(`UPDATE host_threads
      SET vendor_session_id='native-retained',context_tokens=$2, context_window_tokens=$3 WHERE id=$1`, [THREAD, tokens, window]);
    await db.pool.query(`UPDATE runs SET model_override_json=model_override_json ||
      '{"host_thread":{"runtime_session_id":"native-retained"}}'::jsonb WHERE id=$1`, [RUN]);
  }

  it("gives up a session the Run opened itself, however full, for the chosen model", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise();
    const launch = randomUUID();
    await db.pool.query(`UPDATE run_attempts SET launch_id = $2 WHERE run_id = $1`, [RUN, launch]);
    await db.pool.query(`UPDATE runs SET status = 'running', model_override_json = model_override_json || '{"host_thread":{"runtime_session_id":null}}'::jsonb WHERE id = $1`, [RUN]);
    await new PgRunRepository(db.pool).recordParkedHostThreadSession({ run_id: RUN, space_id: SPACE, vendor_session_id: "own-session",
      launch_id: launch, interrupted: { reason: SUBSCRIPTION_QUOTA_EXHAUSTED, context_window: { used: 200_000, size: 1_000_000 } } });
    await db.pool.query(`UPDATE runs SET status = 'failed' WHERE id = $1`, [RUN]);
    await supervise();
    expect((await marker()).recovery.can_switch_model).toBe(true);
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true));
    const switched = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    expect(hostThreadDispatchInputs(switched).resume_session_id).toBeNull();
    expect(switched.model_override_json).toMatchObject({ acp_session_config: expect.arrayContaining([expect.objectContaining({ value: "sonnet" })]) });
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.now() + 1000) })).toBe(1);
  });

  it("skips an advertised alias of the reported model", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise("claude_code", ["claude-opus-4-8", "opus", "sonnet"]);
    await supervise();
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true));
    expect((await marker()).recovery).toMatchObject({switched_model:"sonnet", can_switch_model:false});
    await expect(withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true)))
      .rejects.toMatchObject({statusCode:409});
  });

  it("offers no switch when the remaining advertised choices are aliases", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise("claude_code", ["opus", "claude-opus-4-8"]);
    await supervise();
    expect((await marker()).recovery.can_switch_model).toBe(false);
    expect(await jobs()).toHaveLength(0);
  });

  it.for([null, 4_097])("keeps retained sessions with %s context tokens on their existing model", async (tokens, ctx) => {
    if (!db.available) return ctx.skip();
    await advertise();
    await retainNativeSession(tokens);
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    await saveConversationModelSwitch(db.pool, SPACE, SESSION, AGENT, USER, run.runtime_profile_id!, "claude_code", true);
    await supervise();
    expect((await marker()).recovery).toMatchObject({can_switch_model:false});
    expect((await marker()).recovery.switched_model).toBeUndefined();
    await expect(withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true)))
      .rejects.toMatchObject({statusCode:409});
    expect(await jobs()).toHaveLength(0);
  });

  it("rechecks retained session occupancy when admitting an already authorized switch", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise();
    await retainNativeSession(2_000);
    await supervise();
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true));
    expect((await marker()).recovery.switched_model).toBe("sonnet");
    await retainNativeSession(5_000);
    expect(await releaseHeldRuns(db.pool, {source:emptyQuota, now:new Date(Date.now()+1_000)})).toBe(0);
    expect(await jobs()).toHaveLength(0);
    await retainNativeSession(2_000);
    const nextCheck = Date.parse((await marker()).recovery.next_check_at);
    expect(await releaseHeldRuns(db.pool, {source:emptyQuota, now:new Date(nextCheck+1_000)})).toBe(1);
    expect(await jobs()).toHaveLength(1);
  });

  describe("Antigravity's terminal quota reply", () => {
    const runtime = "acp_antigravity_acp";
    const notice = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h31m12s.";
    const update = (content: Record<string, unknown>) => ({ method: "session/update", params: {
      sessionId: "native-session", update: content,
    } });
    const chunk = (text: string, messageId?: string) => update({
      sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}),
    });
    const end = { id: 4, result: { stopReason: "end_turn" } };

    beforeEach(() => {
      setDynamicRuntimeAdapterSpecs([acpAgentRuntimeAdapterSpec({
        id: "antigravity-acp", name: "Antigravity", description: "",
        version: "1.0.0", license: null, icon: null, repository: null,
        distribution: { kind: "npx", package: "antigravity-acp-test", args: [], env: {} },
        enabled_at: new Date(0).toISOString(), enabled_by_user_id: null,
      })]);
    });
    afterEach(() => { setDynamicRuntimeAdapterSpecs([]); });

    it("keeps the real zero exit and admits one authorized model switch without inferring an account-wide hold", async ctx => {
      if (!db.available) return ctx.skip();
      const result = await persistAcpResult(runtime, [chunk(`\n${notice.slice(0, 40)}`), chunk(`${notice.slice(40)}\n`), end], {
        beforeResume: [update({ sessionUpdate: "tool_call", toolCallId: "previous-tool", title: "Previous turn's work" })],
      });
      expect(result).toMatchObject({
        success: false, exit_code: 0, error_code: SUBSCRIPTION_QUOTA_EXHAUSTED, error_message: notice, output_text: "",
        metadata_json: { runtime_failure: { category: "quota", phase: "prompt", rpc_code: null } },
      });
      const resetsAt = new Date(Date.parse(result.completed_at!) + (2 * 3600 + 31 * 60 + 12) * 1000).toISOString();
      // The second model spends the allowance that ran out as well; only the third is metered apart.
      await advertise(runtime, ["gemini-3-pro", "gemini-3-flash", "claude-sonnet-4-6"]);
      const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
      await saveConversationModelSwitch(db.pool, SPACE, SESSION, AGENT, USER, run.runtime_profile_id!, runtime, true);
      await supervise();
      expect(await marker()).toMatchObject({ resets_at: resetsAt, recovery: { auto_continue: true, switched_model: "claude-sonnet-4-6" } });
      const source = liveQuotaSource(null);
      await expect(source.read(db.pool, { host_id: HOST, host_name: "Server", runtime_key: runtime, installation: "managed:1.0.0" }))
        .resolves.toMatchObject({ window: null });
      const admitted = await Promise.all(Array.from({ length: 2 }, () => releaseHeldRuns(db.pool, { source })));
      expect(admitted).toEqual(expect.arrayContaining([0, 1]));
      expect(await jobs()).toHaveLength(1);
      expect((await jobs())[0]!.payload_json.supervisor_attempt).toBe(2);
    });

    it("keeps a structured authentication error even if the text looks like a quota notice", async ctx => {
      if (!db.available) return ctx.skip();
      const result = await persistAcpResult(runtime, [chunk(notice), {
        id: 4, error: { code: -32603, message: "Sign in again", data: { status: 401 } },
      }]);
      expect(result).toMatchObject({ success: false, error_code: "runtime_auth_required" });
    });

    it("fails a Run whose only reply is that the account must be verified, instead of showing it as an answer", async ctx => {
      if (!db.available) return ctx.skip();
      expect(await persistAcpResult(runtime, [chunk("⚠ Verification Required"), end])).toMatchObject({
        success: false, output_text: "", error_code: "runtime_account_verification_required",
      });
      expect(await marker()).toBeNull();
    });

    it("leaves a matching reply alone when ACP reports generated output tokens", async ctx => {
      if (!db.available) return ctx.skip();
      const result = await persistAcpResult(runtime, [chunk(notice), {
        id: 4, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
      }]);
      expect(result).toMatchObject({ success: true, error_code: null, output_text: notice });
    });

    it.for([
      { label: "a quotation in a normal reply", frames: [chunk(`The log says: ${notice}`)] },
      { label: "a Markdown quotation", frames: [chunk(`> ${notice}`)] },
      { label: "an unfamiliar or partial notice", frames: [chunk("Individual quota reached")] },
      { label: "an earlier assistant message before the final text", frames: [chunk("I inspected the issue.", "first"), chunk(notice, "last")] },
      { label: "a reply after a tool call", frames: [update({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read a file" }), chunk(notice)] },
      { label: "a different CLI", frames: [chunk(notice)], runtime: "codex_cli" },
    ])("does not switch models for $label", async ({ frames, runtime: cli }, ctx) => {
      if (!db.available) return ctx.skip();
      const result = await persistAcpResult(cli ?? runtime, [...frames, end]);
      expect(result).toMatchObject({ success: true, exit_code: 0, error_code: null });
      expect(result.output_text).not.toBe("");
      expect(await marker()).toBeNull();
    });
  });

  it("uses saved conversation consent without another confirmation and permits revocation", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise();
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    const profile = run.runtime_profile_id!;
    expect(await conversationModelSwitchAllowed(db.pool, SPACE, SESSION, AGENT, USER, profile, "claude_code")).toBe(false);
    await saveConversationModelSwitch(db.pool, SPACE, SESSION, AGENT, USER, profile, "claude_code", true);
    expect(await conversationModelSwitchAllowed(db.pool, SPACE, SESSION, AGENT, USER, profile, "claude_code")).toBe(true);
    expect(await conversationModelSwitchAllowed(db.pool, SPACE, SESSION, AGENT, "another-user", profile, "claude_code")).toBe(false);
    expect(await conversationModelSwitchAllowed(db.pool, SPACE, SESSION, AGENT, USER, "another-profile", "claude_code")).toBe(false);
    expect(await conversationModelSwitchAllowed(db.pool, SPACE, SESSION, AGENT, USER, profile, "another-runtime")).toBe(false);
    await supervise();
    expect((await marker()).recovery).toMatchObject({ switched_model: "sonnet", auto_continue: true, settings_model_switch: true });
    await saveConversationModelSwitch(db.pool, SPACE, SESSION, AGENT, USER, profile, "claude_code", false);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.now() + 1000) })).toBe(0);
    expect((await marker()).recovery).toMatchObject({ auto_continue: false, pause_reason: "user" });
    expect(await jobs()).toHaveLength(0);
  });
  it("automatically admits a same-CLI successor after saved consent", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise();
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    await saveConversationModelSwitch(db.pool, SPACE, SESSION, AGENT, USER, run.runtime_profile_id!, "claude_code", true);
    await supervise();
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.now() + 1000) })).toBe(1);
    expect((await jobs())[0].payload_json.supervisor_attempt).toBe(2);
  });
  it.for([false, true])("uses the conversation's same-model preference and rechecks it at reset (revoked: %s)", async (revoked, ctx) => {
    if (!db.available) return ctx.skip();
    await advertise();
    const repository = new PgRunRepository(db.pool);
    const before = (await repository.getRun(SPACE, RUN))!;
    app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [agentsModule, systemActionsModule]);
    __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
    const catalog = () => app!.inject({ url: `/api/v1/agents/${AGENT}/conversation-backends?session_id=${SESSION}` });
    const save = (enabled: boolean) => app!.inject({
      method: "POST", url: "/api/v1/actions/conversation.session_config.save",
      headers: { "idempotency-key": randomUUID() },
      payload: { agent_id: AGENT, session_id: SESSION, allow_quota_auto_continue: enabled },
    });
    expect((await catalog()).json()).toMatchObject({ allow_quota_auto_continue: false, allow_quota_model_switch: false });
    const saved = await save(true);
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await catalog()).json()).toMatchObject({ allow_quota_auto_continue: true, allow_quota_model_switch: false });
    const otherSession = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id, space_id, user_id, agent_id, project_id, status, created_at, updated_at)
      VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [otherSession, SPACE, USER, AGENT, PROJECT]);
    expect(await conversationAutoContinueAllowed(db.pool, SPACE, otherSession, USER)).toBe(false);
    expect(await conversationAutoContinueAllowed(db.pool, SPACE, SESSION, randomUUID())).toBe(false);
    await supervise();
    const held = await marker();
    expect(held.recovery).toMatchObject({ auto_continue: true, settings_auto_continue: true, can_switch_model: true });
    expect(held.recovery.switched_model).toBeUndefined();
    expect((await repository.getRun(SPACE, RUN))!.model_override_json).toEqual(before.model_override_json);
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota })).toBe(0);
    if (revoked) {
      const response = await save(false);
      expect(response.statusCode, response.body).toBe(200);
    }
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.parse(held.resets_at) + 1000) })).toBe(revoked ? 0 : 1);
    expect(await jobs()).toHaveLength(revoked ? 0 : 1);
    if (revoked) expect((await marker()).recovery).toMatchObject({ auto_continue: false, pause_reason: "user" });
  });
  it("waits for consent then switches within the same native session and existing attempt budget", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise();
    await supervise();
    expect((await marker()).recovery).toMatchObject({ can_switch_model: true, auto_continue: false });
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota })).toBe(0);
    await withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true));
    expect((await marker()).recovery).toMatchObject({ switched_model: "sonnet", auto_continue: true });
    const run = (await new PgRunRepository(db.pool).getRun(SPACE, RUN))!;
    expect(run.host_task_thread_id).toBe(THREAD);
    expect(run.model_override_json).toMatchObject({ acp_session_config: [
      { id: "mode", category: "mode", value: "safe" }, { id: "model", category: "model", value: "sonnet" },
    ] });
    expect(await releaseHeldRuns(db.pool, { source: emptyQuota, now: new Date(Date.now() + 1000) })).toBe(1);
    expect(await jobs()).toHaveLength(1);
    expect((await jobs())[0].payload_json.supervisor_attempt).toBe(2);
  });
  it("does not promote a Claude model refusal to an account-wide gate", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`INSERT INTO host_runtime_usage (host_id,runtime_key,installation,quota_json,checked_at)
      VALUES ($1,'claude_code','managed:1.0.0',$2::jsonb,now() - interval '1 minute')`, [HOST, JSON.stringify({
      available: true, session_pct: 15, session_resets: null, week_pct: 20, week_resets: null, error: null,
      windows: [{ id: "seven_day", scope: "account", label: "Weekly", used_pct: 20, resets: null },
        { id: "seven_day_opus", scope: "model", label: "Opus weekly", used_pct: 100, resets: null }],
    })]);
    const reading = await liveQuotaSource(null).read(db.pool, { host_id: HOST, host_name: "Server", runtime_key: "claude_code", installation: "managed:1.0.0" });
    expect(reading.window?.utilization).toBe(20);
  });
  it("refuses stale alternative choices and leaves the waiting Run unchanged", async ctx => {
    if (!db.available) return ctx.skip();
    await advertise(); await supervise();
    await db.pool.query(`UPDATE hosts SET capabilities_json = '{}'::jsonb WHERE id = $1`, [HOST]);
    await expect(withDbTransaction(db.pool, client => updateQuotaRecovery(client, SPACE, RUN, true, new Date(), true)))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await marker()).recovery.auto_continue).toBe(false);
    expect(await jobs()).toHaveLength(0);
  });
});
