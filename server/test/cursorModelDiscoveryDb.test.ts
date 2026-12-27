import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion } from "./support/domainSeeds.js";
import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";
import { acpAgentRuntimeAdapterSpec } from "../src/modules/acpAgents/service.js";
import { PgConversationBackendRepository } from "../src/modules/sessions/conversationBackendRepository.js";
import { PgHostRepository } from "../src/modules/hosts/repository.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { executeRemoteHostCliAdapter } from "../src/modules/runs/remoteHostCliAdapter.js";
import { recordRuntimeReportedModel } from "../src/modules/runs/remoteProviderBinding.js";
import {
  captureObservedSessionScope,
  hasSelectableModelOptions,
  markHostCopyAuthChanged,
  narrowObservedModelOptions,
  recordObservedSessionConfigOptions,
  withCopyAuthChangeWatermarks,
} from "../src/modules/sessions/observedSessionOptions.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import { seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { resolveSessionConfig, sessionConfigRunOverride, validateSessionConfig } from "../src/modules/sessions/sessionConfig.js";
import type { CliCommandExecutor, CliExecutionResult } from "../src/modules/runs/localCliExecution.js";
import type { EnabledAcpAgent } from "../src/modules/acpAgents/settings.js";

const CURSOR_AGENT: EnabledAcpAgent = {
  id: "cursor",
  name: "Cursor",
  description: "Cursor ACP",
  version: "2026.12.15",
  license: "proprietary",
  icon: null,
  repository: null,
  distribution: { kind: "npx", package: "cursor-acp@2026.12.15", args: [], env: {} },
  enabled_at: "2026-12-15T00:00:00.000Z",
  enabled_by_user_id: null,
};

/**
 * Spawns a real Node child process acting as a Cursor 2026.12.15 ACP server
 * and wires its stdio JSON-RPC frames to the real `AcpController`.
 */
function createMockCursorProcessExecutor(
  receivedFrames: Record<string, unknown>[],
  options: { currentModel?: string } = {},
): CliCommandExecutor {
  const initialModel = options.currentModel ?? "default";
  const script = `
    const rl = require("node:readline").createInterface({ input: process.stdin });
    let currentModel = ${JSON.stringify(initialModel)};
    let parameterized = false;
    const buildOptions = () => {
      if (parameterized) {
        return [
          { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "agent", options: [{ value: "agent", name: "Agent" }, { value: "plan", name: "Plan" }] },
          {
            id: "model", name: "Model", category: "model", type: "select", currentValue: currentModel,
            options: [
              { value: "default", name: "Auto" },
              { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet" },
              { value: "gpt-5.2", name: "GPT-5.2" },
            ],
          },
        ];
      }
      return [{
        id: "model", name: "Model", category: "model", type: "select", currentValue: "default[]",
        options: [{ value: "default[]", name: "Auto" }, { value: "sonnet-4[thinking=high]", name: "Sonnet 4 Thinking" }],
      }];
    };
    const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        parameterized = msg.params?.clientCapabilities?._meta?.parameterizedModelPicker === true;
        return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "cursor_login", name: "Cursor Login" }] } });
      }
      if (msg.method === "session/new" || msg.method === "session/resume") {
        return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId || "cursor-live-session", configOptions: buildOptions() } });
      }
      if (msg.method === "session/set_config_option") {
        if (msg.params?.configId === "model") {
          const allowed = parameterized ? ["default", "claude-4.5-sonnet", "gpt-5.2"] : ["default[]", "sonnet-4[thinking=high]"];
          if (!allowed.includes(msg.params.value)) {
            return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Invalid model value: " + msg.params.value } });
          }
          currentModel = msg.params.value;
        }
        return send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: buildOptions() } });
      }
      if (msg.method === "session/prompt") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Executed on " + currentModel } } } });
        return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
      }
    });
  `;
  return {
    async runCommand(input): Promise<CliExecutionResult> {
      const controller = input.stdio_controller!;
      const child = spawn(process.execPath, ["-e", script], { stdio: ["pipe", "pipe", "pipe"] });
      const send = (frame: Record<string, unknown>) => {
        receivedFrames.push(frame);
        if (!child.stdin.destroyed) child.stdin.write(`${JSON.stringify(frame)}\n`);
      };
      const closeStdin = () => {
        if (!child.stdin.destroyed) child.stdin.end();
      };
      let buffer = "";
      child.stdout.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        let at = buffer.indexOf("\n");
        while (at !== -1) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          at = buffer.indexOf("\n");
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          void controller.receive(msg, send, closeStdin);
        }
      });
      input.on_frame_sent?.();
      controller.start(send);
      const exitCode = await new Promise<number>((resolve) => {
        child.once("close", (code) => resolve(code ?? 0));
      });
      const res = controller.result();
      return {
        returncode: res.error ? 1 : exitCode,
        stdout: res.text,
        stderr: res.error ?? "",
        timed_out: false,
      };
    },
  };
}

const db = useTestDatabase(import.meta.filename, { max: 10 });

describe("Cursor real-session option supplementation, isolation, switching, and invalidation (real PostgreSQL + mocked ACP process)", () => {
  beforeAll(() => {
    setDynamicRuntimeAdapterSpecs([acpAgentRuntimeAdapterSpec(CURSOR_AGENT)]);
  });
  afterAll(() => {
    setDynamicRuntimeAdapterSpecs([]);
  });

  beforeEach(async () => {
    if (!db.available) return;
    const now = new Date().toISOString();
    await resetTables(db.pool, ["spaces", "users", "hosts", "machines"], { cascade: true });
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES
         ('user-1', 'Alice', 'active', $1, $1, lower(gen_random_uuid()::text || '@test.invalid'), 'system'),
         ('user-2', 'Bob', 'active', $1, $1, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [now],
    );
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ('space-1', 'Cursor Space', 'team', 'user-1', $1, $1)`,
      [now],
    );
    await seedAgentWithVersion(db.pool, {
      agent: "agent-1",
      version: "ver-1",
      space: "space-1",
      owner: "user-1",
      name: "Cursor Assistant",
      systemPrompt: "You are Cursor Assistant.",
      seedDefaultRuntimeProfile: false,
      now,
    });
    await db.pool.query(
      `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
       VALUES ('machine-1', NULL, 'Instance', 'server', $1, $1)`,
      [now],
    );
    // Built-in host with Cursor 2026.12.15 logged in, but probe returned empty config_options.
    await db.pool.query(
      `INSERT INTO hosts (
         id, owner_user_id, machine_id, name, kind, environment_kind, status,
         capabilities_json, last_heartbeat_at, created_at, updated_at
       ) VALUES (
         'host-1', NULL, 'machine-1', 'Server', 'server', 'server', 'online',
         $2::jsonb, $1, $1, $1
       )`,
      [now, JSON.stringify({
        installations: {
          acp_cursor: [{
            id: "managed:2026.12.15",
            version: "2026.12.15",
            logged_in: true,
            health_check_protocol: "acp",
            options: {
              config_options: [],
              auth_methods: [{ id: "cursor_login", name: "Cursor Login", description: null, type: "agent", args: [], env: {} }],
              session_available: null,
            },
          }],
        },
      })],
    );
    await db.pool.query(
      `INSERT INTO agent_runtime_profiles (
         id, space_id, agent_id, name, runtime_key, backend_mode,
         execution_host_id, workspace_mode, runtime_installation,
         runtime_config_json, runtime_policy_json, enabled, is_default, created_at, updated_at
       ) VALUES (
         'profile-cursor', 'space-1', 'agent-1', 'Cursor Native', 'acp_cursor', 'runtime_native',
         'host-1', 'managed', 'managed:2026.12.15', '{}'::jsonb, '{}'::jsonb, true, true, $1, $1
       )`,
      [now],
    );
    await db.pool.query(
      `INSERT INTO sessions (id, space_id, user_id, agent_id, title, status, created_at, updated_at)
       VALUES
         ('session-1', 'space-1', 'user-1', 'agent-1', 'Conv 1', 'active', $1, $1),
         ('session-2', 'space-1', 'user-1', 'agent-1', 'Conv 2', 'active', $1, $1)`,
      [now],
    );
    await db.pool.query(
      `INSERT INTO session_conversation_backends (
         id, space_id, session_id, bound_by_user_id, agent_id, runtime_profile_id,
         runtime_key_snapshot, backend_mode_snapshot, session_config_json, created_at, updated_at
       ) VALUES
         ('bind-1', 'space-1', 'session-1', 'user-1', 'agent-1', 'profile-cursor', 'acp_cursor', 'runtime_native',
          '[{"id":"model","type":"select","category":"model","value":"default"}]'::jsonb, $1, $1),
         ('bind-2', 'space-1', 'session-2', 'user-1', 'agent-1', 'profile-cursor', 'acp_cursor', 'runtime_native',
          '[{"id":"model","type":"select","category":"model","value":"default[]"}]'::jsonb, $1, $1)`,
      [now],
    );
  });

  it("supplements empty probe from a real successful session with strict user/session/copy/auth isolation, validates save, and confirms set_config_option receipt on the next Run", async () => {
    if (!db.available) return;
    const backends = new PgConversationBackendRepository(db.pool);
    const runs = new PgRunRepository(db.pool);
    const threads = new PgHostThreadRepository(db.pool);
    const hosts = new PgHostRepository(db.pool);

    // 1. Cold state with empty probe and no prior real session: never guesses.
    const cold = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1");
    expect(cold[0]?.session_config_options).toEqual([]);

    // 2. Execute Run 1 against the real mocked Cursor 2026.12.15 subprocess.
    const thread = await threads.getOrCreateForDirect({
      executionHostId: "host-1",
      workspaceMode: "managed",
      userId: "user-1",
      agentId: "agent-1",
      runtimeKey: "acp_cursor",
      runtimeInstallation: "managed:2026.12.15",
      createdByUserId: "user-1",
    });
    const snapshot = {
      runtime_key: "acp_cursor",
      backend_mode: "runtime_native",
      execution_host_id: "host-1",
      workspace_mode: "managed",
      runtime_installation: "managed:2026.12.15",
    };
    const stampRun = async (runId: string) => {
      await db.pool.query(
        `UPDATE runs
            SET runtime_key = 'acp_cursor',
                runtime_profile_id = 'profile-cursor',
                runtime_profile_selection_source = 'explicit',
                runtime_profile_snapshot_json = $2::jsonb,
                host_task_thread_id = $3
          WHERE id = $1`,
        [runId, JSON.stringify(snapshot), thread.id],
      );
      return (await runs.getAgentRun("space-1", runId))!;
    };
    const run1 = await stampRun((await runs.createQueuedRun({
      space_id: "space-1",
      agent_id: "agent-1",
      user_id: "user-1",
      execution_kind: "agent",
      runtime_profile_id: "profile-cursor",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      run_type: "agent",
      trigger_origin: "manual",
      mode: "live",
      prompt: "First Cursor turn",
      model_override_json: { installation: "managed:2026.12.15" },
    })).id);
    const frames1: Record<string, unknown>[] = [];
    const out1 = await executeRemoteHostCliAdapter(
      {
        run: run1,
        prompt: "First Cursor turn",
        model: null,
        resume_session_id: null,
        workspace: { kind: "managed", agent_id: "agent-1", container: { kind: "direct", user_id: "user-1" } },
      },
      "host-1",
      null,
      {
        db: db.pool,
        executor: createMockCursorProcessExecutor(frames1),
        bindings: {
          async resolve() { return null; },
          async record() {},
          async profileScope() { return { agent_id: "agent-1", container_kind: "direct", container_id: "user-1" }; },
          observeModel: (runId, spaceId, model) => recordRuntimeReportedModel(db.pool, runId, spaceId, model),
          captureObservedSessionScope: (scopeInput) => captureObservedSessionScope(db.pool, scopeInput),
          observeSessionConfigOptions: (observed) => recordObservedSessionConfigOptions(db.pool, observed),
        },
      },
    );
    expect(out1.error_message).toBeNull();
    expect(out1.success).toBe(true);
    await db.pool.query(`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = $1`, [run1.id]);
    await threads.recordRunOutcome(thread.id, {
      lastRunId: run1.id,
      vendorSessionId: "cursor-live-session",
      sessionReset: false,
      landed: true,
      contextWindow: { used: 100_000, size: 128_000 },
    });

    // 3. Same user + session + agent + copy now sees narrowed model options; other user and other session stay isolated!
    //    Also verify stored observation narrowed to model-only (no `mode`) and contains no raw account ids.
    const rawObserved = (await db.pool.query<{ observed: Record<string, unknown> }>(
      `SELECT model_override_json->'acp_observed_session_config' AS observed FROM runs WHERE id = $1`,
      [run1.id],
    )).rows[0]?.observed;
    expect(rawObserved?.options).toHaveLength(1);
    expect((rawObserved?.options as Array<{ category?: string }>)[0]?.category).toBe("model");
    expect(rawObserved).not.toHaveProperty("accounts_key");

    // Host API view strips server-only copy_auth_changed_at watermark while DB reads keep it.
    await markHostCopyAuthChanged(db.pool, "host-1", "acp_cursor", "managed:2026.12.15", new Date(Date.now() - 60_000).toISOString());
    const visibleHosts = await hosts.listVisibleTo("user-1");
    expect(visibleHosts[0]?.capabilities_json).not.toHaveProperty("copy_auth_changed_at");

    const supplemented = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1");
    const modelOpt = supplemented[0]?.session_config_options?.find((o) => o.category === "model" && o.type === "select");
    expect(modelOpt?.type === "select" ? modelOpt.options.map((c) => c.value) : []).toEqual([
      "default", "claude-4.5-sonnet", "gpt-5.2",
    ]);

    const otherUser = await backends.listOptionsForSession("space-1", "user-2", "agent-1", null, "session-1");
    expect(otherUser[0]?.session_config_options).toEqual([]);

    const otherSession = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-2");
    expect(otherSession[0]?.session_config_options).toEqual([]);

    // 4. Server save validation matches display options and does not overwrite session-2.
    const resolvedForSave = await backends.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
      requested: { runtime_profile_id: "profile-cursor" },
    });
    const validated = validateSessionConfig(
      [{ id: "model", type: "select", category: "model", value: "gpt-5.2" }],
      resolvedForSave.session_config_options ?? [],
    );
    await backends.saveSessionConfig("space-1", "session-1", "agent-1", validated);
    expect(await backends.sessionConfig("space-1", "session-1", "agent-1")).toEqual(validated);
    expect(await backends.sessionConfig("space-1", "session-2", "agent-1")).toEqual([
      { id: "model", type: "select", category: "model", value: "default[]" },
    ]);

    // 5. Next manual Run dispatches with saved gpt-5.2, sends set_config_option, and confirms ACP receipt!
    const nextConfig = await resolveSessionConfig(
      undefined,
      () => backends.sessionConfig("space-1", "session-1", "agent-1"),
      resolvedForSave.session_config_options ?? [],
      "acp_cursor",
    );
    const run2 = await stampRun((await runs.createQueuedRun({
      space_id: "space-1",
      agent_id: "agent-1",
      user_id: "user-1",
      execution_kind: "agent",
      runtime_profile_id: "profile-cursor",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      run_type: "agent",
      trigger_origin: "manual",
      mode: "live",
      prompt: "Switch to gpt-5.2",
      model_override_json: {
        installation: "managed:2026.12.15",
        ...sessionConfigRunOverride(nextConfig),
      },
    })).id);
    const frames2: Record<string, unknown>[] = [];
    const out2 = await executeRemoteHostCliAdapter(
      {
        run: run2,
        prompt: "Switch to gpt-5.2",
        model: null,
        resume_session_id: null,
        workspace: { kind: "managed", agent_id: "agent-1", container: { kind: "direct", user_id: "user-1" } },
      },
      "host-1",
      null,
      {
        db: db.pool,
        executor: createMockCursorProcessExecutor(frames2),
        bindings: {
          async resolve() { return null; },
          async record() {},
          async profileScope() { return { agent_id: "agent-1", container_kind: "direct", container_id: "user-1" }; },
          observeModel: (runId, spaceId, model) => recordRuntimeReportedModel(db.pool, runId, spaceId, model),
          captureObservedSessionScope: (scopeInput) => captureObservedSessionScope(db.pool, scopeInput),
          observeSessionConfigOptions: (observed) => recordObservedSessionConfigOptions(db.pool, observed),
        },
      },
    );
    expect(out2.success).toBe(true);
    expect(out2.output_text).toBe("Executed on gpt-5.2");
    expect(frames2).toContainEqual(expect.objectContaining({
      method: "session/set_config_option",
      params: expect.objectContaining({ configId: "model", value: "gpt-5.2" }),
    }));
    const run2Row = (await db.pool.query<{ model: string | null }>(
      `SELECT model_override_json->>'runtime_reported_model' AS model FROM runs WHERE id = $1`,
      [run2.id],
    )).rows[0];
    expect(run2Row?.model).toBe("gpt-5.2");

    // 6. Unattended resumed turn on a high-occupancy thread preserves original session handoff protection.
    const run3 = await stampRun((await runs.createQueuedRun({
      space_id: "space-1",
      agent_id: "agent-1",
      user_id: "user-1",
      execution_kind: "agent",
      runtime_profile_id: "profile-cursor",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      run_type: "agent",
      trigger_origin: "automation",
      mode: "live",
      prompt: "Unattended model change on full context",
      model_override_json: {
        installation: "managed:2026.12.15",
        ...sessionConfigRunOverride(nextConfig),
      },
    })).id);
    const frames3: Record<string, unknown>[] = [];
    const out3 = await executeRemoteHostCliAdapter(
      {
        run: run3,
        prompt: "Unattended model change on full context",
        model: null,
        resume_session_id: "cursor-live-session",
        workspace: { kind: "managed", agent_id: "agent-1", container: { kind: "direct", user_id: "user-1" } },
      },
      "host-1",
      null,
      {
        db: db.pool,
        executor: createMockCursorProcessExecutor(frames3, { currentModel: "default" }),
        bindings: {
          async resolve() { return null; },
          async record() {},
          async profileScope() { return { agent_id: "agent-1", container_kind: "direct", container_id: "user-1" }; },
        },
      },
    );
    expect(out3.success).toBe(false);
    expect(frames3.some((f) => f.method === "session/set_config_option" || f.method === "session/prompt")).toBe(false);

    // 7. Re-login / logout watermark or copy generation change invalidates observed options immediately.
    await markHostCopyAuthChanged(db.pool, "host-1", "acp_cursor", "managed:2026.12.15", new Date(Date.now() + 5_000).toISOString());
    const afterAuthChange = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1");
    expect(afterAuthChange[0]?.session_config_options).toEqual([]);

    // Also verify copy generation rotation / logout heartbeat invalidates.
    await hosts.recordHeartbeat("host-1", {
      runtime_probes_applied: true,
      capabilities_json: {
        installations: {
          acp_cursor: [{
            id: "managed:2026.12.15",
            version: "2026.12.15",
            logged_in: false,
            options: { config_options: [], session_available: false },
          }],
        },
      },
    });
    const afterLogout = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1");
    expect(afterLogout[0]?.session_config_options).toEqual([]);
  });

  it("invalidates observed options when copy generation rotates on reinstall", async () => {
    if (!db.available) return;
    const backends = new PgConversationBackendRepository(db.pool);
    const runs = new PgRunRepository(db.pool);
    const run = await runs.createQueuedRun({
      space_id: "space-1",
      agent_id: "agent-1",
      user_id: "user-1",
      execution_kind: "agent",
      runtime_profile_id: "profile-cursor",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      run_type: "agent",
      trigger_origin: "manual",
      mode: "live",
      prompt: "Seed observation",
    });
    await db.pool.query(
      `UPDATE runs
          SET runtime_key = 'acp_cursor',
              runtime_profile_id = 'profile-cursor',
              runtime_profile_selection_source = 'explicit',
              runtime_profile_snapshot_json = $2::jsonb
        WHERE id = $1`,
      [run.id, JSON.stringify({
        runtime_key: "acp_cursor",
        backend_mode: "runtime_native",
        execution_host_id: "host-1",
        workspace_mode: "managed",
        runtime_installation: "managed:2026.12.15",
      })],
    );
    const launchScope = await captureObservedSessionScope(db.pool, {
      hostId: "host-1",
      runtimeKey: "acp_cursor",
      installation: "managed:2026.12.15",
    });
    expect(launchScope).not.toBeNull();
    await recordObservedSessionConfigOptions(db.pool, {
      runId: run.id,
      spaceId: "space-1",
      launchScope: launchScope!,
      options: [{
        id: "model", name: "Model", description: null, category: "model", type: "select", current_value: "default",
        options: [{ value: "default", name: "Auto", description: null, group: null }, { value: "gpt-5.2", name: "GPT-5.2", description: null, group: null }],
      }],
    });
    await db.pool.query(`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = $1`, [run.id]);
    expect((await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1"))[0]?.session_config_options).toHaveLength(1);

    await db.pool.query(
      `INSERT INTO host_cli_copy_generations (host_id, runtime_key, installation, generation, appeared_at)
       VALUES ('host-1', 'acp_cursor', 'managed:2026.12.15', $1, now())`,
      [randomUUID()],
    );
    expect((await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1"))[0]?.session_config_options).toEqual([]);
  });

  it("discards observed options when login/account changes mid-Run, and keeps heartbeats prototype-safe and bounded", async () => {
    if (!db.available) return;
    const backends = new PgConversationBackendRepository(db.pool);
    const hosts = new PgHostRepository(db.pool);
    const runs = new PgRunRepository(db.pool);

    // Seed copy with Account A logged in, empty probe options.
    await hosts.recordHeartbeat("host-1", {
      runtime_probes_applied: true,
      capabilities_json: {
        installations: {
          acp_cursor: [{
            id: "managed:2026.12.15",
            version: "2026.12.15",
            logged_in: true,
            accounts: [{ id: "acct-A-secret@example.com", kind: "subscription" }],
            options: { config_options: [], session_available: null },
          }],
        },
      },
    });
    const runA = await runs.createQueuedRun({
      space_id: "space-1", agent_id: "agent-1", user_id: "user-1", execution_kind: "agent",
      runtime_profile_id: "profile-cursor", runtime_profile_selection_source: "explicit",
      session_id: "session-1", run_type: "agent",
      trigger_origin: "manual", mode: "live", prompt: "Account A turn",
    });
    await db.pool.query(
      `UPDATE runs SET runtime_key = 'acp_cursor', runtime_profile_id = 'profile-cursor',
        runtime_profile_selection_source = 'explicit',
        runtime_profile_snapshot_json = '{"runtime_key":"acp_cursor","backend_mode":"runtime_native","execution_host_id":"host-1","workspace_mode":"managed","runtime_installation":"managed:2026.12.15"}'::jsonb
       WHERE id = $1`,
      [runA.id],
    );

    // Pin launch scope under Account A BEFORE Account B logs in.
    const launchScopeA = await captureObservedSessionScope(db.pool, {
      hostId: "host-1",
      runtimeKey: "acp_cursor",
      installation: "managed:2026.12.15",
    });
    expect(launchScopeA).not.toBeNull();
    expect(launchScopeA!.accounts_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(launchScopeA!.accounts_hash).not.toContain("acct-A");

    // While Run A is still running, the user re-logs in as Account B!
    await markHostCopyAuthChanged(db.pool, "host-1", "acp_cursor", "managed:2026.12.15");
    await hosts.recordHeartbeat("host-1", {
      runtime_probes_applied: true,
      capabilities_json: {
        installations: {
          acp_cursor: [{
            id: "managed:2026.12.15",
            version: "2026.12.15",
            logged_in: true,
            accounts: [{ id: "acct-B-secret@example.com", kind: "subscription" }],
            options: { config_options: [], session_available: null },
          }],
        },
      },
    });

    // Run A finishes AFTER Account B logged in -> Account A's catalog MUST be discarded!
    await recordObservedSessionConfigOptions(db.pool, {
      runId: runA.id,
      spaceId: "space-1",
      launchScope: launchScopeA!,
      options: [{
        id: "model", name: "Model", description: null, category: "model", type: "select", current_value: "default",
        options: [{ value: "default", name: "Auto", description: null, group: null }, { value: "acct-a-only-model", name: "A Only", description: null, group: null }],
      }],
    });
    await db.pool.query(`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = $1`, [runA.id]);
    const accountBRow = (await db.pool.query<{ has_obs: boolean }>(
      `SELECT (COALESCE(model_override_json, '{}'::jsonb) ? 'acp_observed_session_config') AS has_obs FROM runs WHERE id = $1`,
      [runA.id],
    )).rows[0];
    expect(accountBRow?.has_obs).toBe(false);
    expect((await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1"))[0]?.session_config_options).toEqual([]);

    // Non-Cursor runtimes are never captured or stamped.
    expect(await captureObservedSessionScope(db.pool, {
      hostId: "host-1", runtimeKey: "codex_cli", installation: "managed:1.0.0",
    })).toBeNull();

    // Prototype-safe & bounded watermarks: inherited names and non-Cursor runtimes are ignored, vanished copies pruned.
    const maliciousPrev = {
      installations: {
        acp_cursor: [
          { id: "managed:old", version: "old", logged_in: true, options: null },
          { id: "managed:keep", version: "keep", logged_in: true, options: null },
        ],
        codex_cli: [{ id: "managed:1.0", version: "1.0", logged_in: true, options: null }],
      },
      copy_auth_changed_at: {
        constructor: { polluted: "2026-12-20T00:00:00.000Z" },
        codex_cli: { "managed:1.0": "2026-12-20T00:00:00.000Z" },
        acp_cursor: { "managed:old": "2026-12-19T00:00:00.000Z", "managed:keep": "2026-12-19T00:00:00.000Z" },
      },
    };
    const nextReport = withCopyAuthChangeWatermarks(
      {
        installations: {
          acp_cursor: [{ id: "managed:keep", version: "keep", logged_in: true, options: null }],
          codex_cli: [{ id: "managed:1.0", version: "1.0", logged_in: false, options: null }],
        },
      },
      maliciousPrev,
      false,
      "2026-12-20T01:00:00.000Z",
    );
    const wm = nextReport.copy_auth_changed_at as Record<string, Record<string, string>>;
    expect(Object.keys(wm)).toEqual(["acp_cursor"]);
    expect(Object.keys(wm.acp_cursor!)).toEqual(["managed:keep"]);
    expect(wm.acp_cursor!["managed:keep"]).toBe("2026-12-19T00:00:00.000Z");
  });

  it("enforces unstripped watermarks on the real Room path and preserves saved default[] when saving another Room option without relaxing new-choice validation", async () => {
    if (!db.available) return;
    const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
    const backends = new PgConversationBackendRepository(db.pool, config);
    const runs = new PgRunRepository(db.pool, config);
    const execService = new ConversationExecutionContextService(db.pool);
    const runtime = await operationRuntime(config);

    // Seed a real Project + Room + initialized Room conversation with Cursor saved on legacy `default[]` + `mode: agent`.
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, 'space-1', 'user-1', 'owner', 'active', now(), now())
       ON CONFLICT DO NOTHING`,
      [randomUUID()],
    );
    const projectId = randomUUID();
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ($1, 'space-1', 'user-1', 'Cursor Room Project', 'active', now(), now())`,
      [projectId],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    const roomId = (await db.pool.query<{ id: string }>(
      `SELECT id FROM rooms WHERE space_id = 'space-1' AND project_id = $1 LIMIT 1`,
      [projectId],
    )).rows[0]!.id;
    await db.pool.query(
      `UPDATE agents SET access_project_id = $1, visibility = 'space_shared' WHERE id = 'agent-1'`,
      [projectId],
    );
    await db.pool.query(`DELETE FROM room_agent_members WHERE room_id = $1`, [roomId]);
    await db.pool.query(
      `INSERT INTO room_agent_members (id, space_id, room_id, agent_id, role, status, created_at, updated_at)
       VALUES ($1, 'space-1', $2, 'agent-1', 'manager', 'active', now(), now())`,
      [randomUUID(), roomId],
    );
    const roomSessionId = randomUUID();
    await db.pool.query(
      `INSERT INTO sessions (id, space_id, room_id, project_id, status, created_at, updated_at)
       VALUES ($1, 'space-1', $2, $3, 'active', now(), now())`,
      [roomSessionId, roomId, projectId],
    );
    // Give Host a non-model `mode` option from probe while `model` list is empty (or comes from real session).
    await db.pool.query(
      `UPDATE hosts SET capabilities_json = $1::jsonb WHERE id = 'host-1'`,
      [
        JSON.stringify({
          installations: {
            acp_cursor: [{
              id: "managed:2026.12.15",
              version: "2026.12.15",
              runtime_version: "2026.12.15",
              health_check_protocol: "acp",
              logged_in: true,
              options: {
                config_options: [{
                  id: "mode", name: "Mode", description: null, category: "mode", type: "select", current_value: "agent",
                  options: [{ value: "agent", name: "Agent", description: null, group: null }, { value: "plan", name: "Plan", description: null, group: null }],
                }],
                auth_methods: [{ id: "cursor_login", name: "Cursor Login", description: null, type: "agent", args: [], env: {} }],
                session_available: null,
              },
            }],
          },
        }),
      ],
    );

    const preview = await execService.preview({ spaceId: "space-1", userId: "user-1" }, roomSessionId);
    await execService.initialize({ spaceId: "space-1", userId: "user-1" }, roomSessionId, {
      selection: { execution_host_id: "host-1", primary: { kind: "managed" } },
      participants_revision: preview.summary.participants_revision,
      participant_agent_ids: ["agent-1"],
      runtime: {
        agent_id: "agent-1",
        runtime_profile_id: "profile-cursor",
        runtime_key: "acp_cursor",
        runtime_installation: "managed:2026.12.15",
      },
    });
    const legacySaved = [
      { id: "model", type: "select" as const, category: "model", value: "default[]" },
      { id: "mode", type: "select" as const, category: "mode", value: "agent" },
    ];
    await backends.saveSessionConfig("space-1", roomSessionId, "agent-1", legacySaved);

    // Record a real successful Run observation for this Room conversation.
    const launchScope = await captureObservedSessionScope(db.pool, {
      hostId: "host-1", runtimeKey: "acp_cursor", installation: "managed:2026.12.15",
    });
    const roomRun = await runs.createQueuedRun({
      space_id: "space-1", agent_id: "agent-1", user_id: "user-1", execution_kind: "agent",
      runtime_profile_id: "profile-cursor", runtime_profile_selection_source: "explicit",
      session_id: roomSessionId, run_type: "agent",
      trigger_origin: "manual", mode: "live", prompt: "Room Cursor turn",
    });
    await db.pool.query(
      `UPDATE runs SET runtime_key = 'acp_cursor', runtime_profile_id = 'profile-cursor',
        runtime_profile_selection_source = 'explicit',
        runtime_profile_snapshot_json = '{"runtime_key":"acp_cursor","backend_mode":"runtime_native","execution_host_id":"host-1","workspace_mode":"managed","runtime_installation":"managed:2026.12.15"}'::jsonb
       WHERE id = $1`,
      [roomRun.id],
    );
    await recordObservedSessionConfigOptions(db.pool, {
      runId: roomRun.id,
      spaceId: "space-1",
      launchScope: launchScope!,
      options: [{
        id: "model", name: "Model", description: null, category: "model", type: "select", current_value: "default",
        options: [
          { value: "default", name: "Auto", description: null, group: null },
          { value: "gpt-5.2", name: "GPT-5.2", description: null, group: null },
        ],
      }],
    });
    await db.pool.query(`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = $1`, [roomRun.id]);

    // Real Room path sees merged mode (from probe) + model (from observed session).
    const roomOptions = await backends.listOptionsForSession("space-1", "user-1", "agent-1", projectId, roomSessionId);
    expect(roomOptions[0]?.session_config_options?.map((o) => o.id).sort()).toEqual(["mode", "model"]);

    const actor = sessionActor({ spaceId: "space-1", userId: "user-1" });
    // 1. Changing ONLY `mode` to `plan` while preserving saved `default[]` succeeds (NOT 422!) and keeps `default[]` verbatim.
    const modeOnlySave = await runtime.execute(
      "conversation.session_config.save",
      {
        session_id: roomSessionId,
        agent_id: "agent-1",
        runtime_profile_id: "profile-cursor",
        session_config: [
          { id: "model", type: "select", category: "model", value: "default[]" },
          { id: "mode", type: "select", category: "mode", value: "plan" },
        ],
      },
      actor,
      randomUUID(),
      randomUUID(),
    );
    expect(modeOnlySave.http_status, JSON.stringify(modeOnlySave.body)).toBe(200);
    expect(await backends.sessionConfig("space-1", roomSessionId, "agent-1")).toEqual([
      { id: "model", type: "select", category: "model", value: "default[]" },
      { id: "mode", type: "select", category: "mode", value: "plan" },
    ]);

    // 2. Submitting a NEW unadvertised variant or concrete model STILL fails with 422!
    const badVariantSave = await runtime.execute(
      "conversation.session_config.save",
      {
        session_id: roomSessionId,
        agent_id: "agent-1",
        runtime_profile_id: "profile-cursor",
        session_config: [
          { id: "model", type: "select", category: "model", value: "invented[]" },
          { id: "mode", type: "select", category: "mode", value: "plan" },
        ],
      },
      actor,
      randomUUID(),
      randomUUID(),
    );
    expect(badVariantSave.http_status).toBe(422);

    // 3. Switching to advertised `gpt-5.2` succeeds, and submitting `default[]` afterwards is rejected with 422.
    const switchSave = await runtime.execute(
      "conversation.session_config.save",
      {
        session_id: roomSessionId,
        agent_id: "agent-1",
        runtime_profile_id: "profile-cursor",
        session_config: [
          { id: "model", type: "select", category: "model", value: "gpt-5.2" },
          { id: "mode", type: "select", category: "mode", value: "plan" },
        ],
      },
      actor,
      randomUUID(),
      randomUUID(),
    );
    expect(switchSave.http_status, JSON.stringify(switchSave.body)).toBe(200);
    const replayLegacySave = await runtime.execute(
      "conversation.session_config.save",
      {
        session_id: roomSessionId,
        agent_id: "agent-1",
        runtime_profile_id: "profile-cursor",
        session_config: [
          { id: "model", type: "select", category: "model", value: "default[]" },
          { id: "mode", type: "select", category: "mode", value: "plan" },
        ],
      },
      actor,
      randomUUID(),
      randomUUID(),
    );
    expect(replayLegacySave.http_status).toBe(422);

    // 4. Advancing copy_auth_changed_at watermark invalidates observed models on the real Room path too!
    await markHostCopyAuthChanged(db.pool, "host-1", "acp_cursor", "managed:2026.12.15", new Date(Date.now() + 5_000).toISOString());
    const afterRoomWatermark = await backends.listOptionsForSession("space-1", "user-1", "agent-1", projectId, roomSessionId);
    expect(afterRoomWatermark[0]?.session_config_options?.some((o) => o.category === "model")).toBe(false);
    // Non-model mode option from probe stays intact.
    expect(afterRoomWatermark[0]?.session_config_options?.some((o) => o.category === "mode")).toBe(true);
  });

  it("does not mistake a real default-only model option for switchable models and still supplements from observed session options", async () => {
    if (!db.available) return;
    const defaultOnlyOption = [{
      id: "model",
      name: "Model",
      description: null,
      category: "model",
      type: "select" as const,
      current_value: "default",
      options: [{ value: "default", name: "Auto", description: null, group: null }],
    }];
    expect(hasSelectableModelOptions(defaultOnlyOption)).toBe(false);
    expect(narrowObservedModelOptions(defaultOnlyOption)).toEqual([]);

    // Host reports mode + real default-only model (no concrete choices).
    await db.pool.query(
      `UPDATE hosts
          SET capabilities_json = jsonb_set(
            capabilities_json,
            '{installations,acp_cursor,0,options,config_options}',
            $1::jsonb
          )
        WHERE id = 'host-1'`,
      [JSON.stringify([
        {
          id: "mode", name: "Mode", description: null, category: "mode", type: "select",
          current_value: "agent", options: [{ value: "agent", name: "Agent", description: null, group: null }],
        },
        ...defaultOnlyOption,
      ])],
    );

    const runs = new PgRunRepository(db.pool);
    const run = await runs.createQueuedRun({
      space_id: "space-1",
      agent_id: "agent-1",
      user_id: "user-1",
      execution_kind: "agent",
      runtime_profile_id: "profile-cursor",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      run_type: "agent",
      trigger_origin: "manual",
      mode: "live",
      prompt: "Seed observation",
    });
    await db.pool.query(
      `UPDATE runs
          SET runtime_key = 'acp_cursor',
              runtime_profile_id = 'profile-cursor',
              runtime_profile_selection_source = 'explicit',
              runtime_profile_snapshot_json = $2::jsonb
        WHERE id = $1`,
      [run.id, JSON.stringify({
        runtime_key: "acp_cursor",
        backend_mode: "runtime_native",
        execution_host_id: "host-1",
        workspace_mode: "managed",
        runtime_installation: "managed:2026.12.15",
      })],
    );

    const launchScope = await captureObservedSessionScope(db.pool, {
      hostId: "host-1",
      runtimeKey: "acp_cursor",
      installation: "managed:2026.12.15",
    });
    expect(launchScope).not.toBeNull();
    await recordObservedSessionConfigOptions(db.pool, {
      runId: run.id,
      spaceId: "space-1",
      launchScope: launchScope!,
      options: [{
        id: "model",
        name: "Model",
        description: null,
        category: "model",
        type: "select",
        current_value: "default",
        options: [
          { value: "default", name: "Auto", description: null, group: null },
          { value: "claude-4.5-sonnet", name: "Claude 4.5 Sonnet", description: null, group: null },
        ],
      }],
    });
    await db.pool.query(`UPDATE runs SET status = 'succeeded', ended_at = now() WHERE id = $1`, [run.id]);

    const backends = new PgConversationBackendRepository(db.pool);
    const listed = await backends.listOptionsForSession("space-1", "user-1", "agent-1", null, "session-1");
    const modelOpt = listed[0]?.session_config_options?.find((o) => o.category === "model" && o.type === "select");
    expect(modelOpt?.type === "select" ? modelOpt.options.map((c) => c.value) : []).toEqual([
      "default",
      "claude-4.5-sonnet",
    ]);
  });
});
