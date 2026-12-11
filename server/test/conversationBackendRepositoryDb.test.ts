import { randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import {
  ConversationBackendError,
  PgConversationBackendRepository,
} from "../src/modules/sessions/conversationBackendRepository.js";
import {
  ConversationTurnInProgressError,
  PgConversationRuntimeSessionRepository,
} from "../src/modules/sessions/conversationRuntimeSessionRepository.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { PgAgentRepository } from "../src/modules/agents/repository.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";

let repository: PgConversationBackendRepository | undefined;

const db = useTestDatabase(import.meta.filename, { max: 10 });

beforeAll(async () => {
  if (!db.available) return;
  const testPool = db.pool;
  repository = new PgConversationBackendRepository(testPool);
});

beforeEach(async () => {
  if (!db.available) return;
  const now = new Date().toISOString();
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines"], { cascade: true });
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES
       ('user-1', 'Conversation Owner', 'active', $1, $1, lower(gen_random_uuid()::text || '@test.invalid'), 'system'),
       ('user-2', 'Other Member', 'active', $1, $1, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [now],
  );
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ('space-1', 'Conversation Space', 'team', 'user-1', $1, $1)`,
    [now],
  );
  await db.pool.query(
    `INSERT INTO agents (
       id, space_id, owner_user_id, name, status, agent_kind,
       current_version_id, visibility, created_at, updated_at
     ) VALUES (
       'agent-1', 'space-1', 'user-1', 'Shared Assistant', 'active',
       'standard', NULL, 'space_shared', $1, $1
     )`,
    [now],
  );
  // A CLI profile names a host and a copy on it. There is no server-side
  // installation to fall back to, so a profile without a host is offered as
  // no backend at all.
  await db.pool.query(
    `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
     VALUES ('machine-1', NULL, 'Instance', 'server', $1, $1)`,
    [now],
  );
  await db.pool.query(
    `INSERT INTO hosts (
       id, owner_user_id, machine_id, name, kind, environment_kind, status,
       capabilities_json, last_heartbeat_at, created_at, updated_at
     ) VALUES (
       'host-1', NULL, 'machine-1', 'Server', 'server', 'server', 'online',
       '{"installations":{"claude_code":[{"id":"managed:1.0.0","version":"1.0.0","logged_in":true,"health_check_protocol":"acp"}]}}'::jsonb,
       $1, $1, $1
     )`,
    [now],
  );
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,
       space_id,
       agent_id,
       name,
       runtime_key,
       backend_mode,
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
       'runtime-cli',
       'space-1',
       'agent-1',
       'Subscription',
       'claude_code',
       'runtime_native',
       'host-1',
       'managed',
       'managed:1.0.0',
       '{}'::jsonb,
       '{}'::jsonb,
       true,
       true,
       $1,
       $1
     )`,
    [now],
  );
  await db.pool.query(
    `INSERT INTO agent_runtime_profiles (
       id,
       space_id,
       agent_id,
       name,
       runtime_key,
       backend_mode,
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
       'runtime-cli-standby',
       'space-1',
       'agent-1',
       'Subscription standby',
       'claude_code',
       'runtime_native',
       'host-1',
       'managed',
       'managed:1.0.0',
       '{}'::jsonb,
       '{}'::jsonb,
       true,
       false,
       $1,
       $1
     )`,
    [now],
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
       risk_level,
       created_at
     ) VALUES (
       'version-1',
       'agent-1',
       'space-1',
       'v1',
       'Be useful.',
       '{}'::jsonb,
       '{}'::jsonb,
       '[]'::jsonb,
       '{}'::jsonb,
       'low',
       $1
     )`,
    [now],
  );
  await db.pool.query(
    "UPDATE agents SET current_version_id = 'version-1' WHERE id = 'agent-1'",
  );
  await db.pool.query(
    `INSERT INTO sessions (
       id, space_id, user_id, agent_id, title, status, created_at, updated_at
     ) VALUES (
       'session-1', 'space-1', 'user-1', NULL, 'Thread', 'active', $1, $1
     )`,
    [now],
  );
});

describe("PgConversationBackendRepository (real Postgres)", () => {

  it("persists saved options without a message and isolates session and Space reads", async (ctx) => {
    if (!db.available || !repository) return ctx.skip();
    await repository.resolveBinding({ space_id: "space-1", user_id: "user-1", session_id: "session-1", agent_id: "agent-1" });
    const fast = { id: "fast", type: "boolean", category: "model_config", value: true };
    await new PgRunRepository(db.pool).createQueuedRun({
      execution_kind: "agent", agent_id: "agent-1", space_id: "space-1", user_id: "user-1",
      mode: "live", run_type: "agent", trigger_origin: "manual", runtime_profile_id: "runtime-cli",
      runtime_profile_selection_source: "explicit", session_id: "session-1", prompt: "previous turn",
      model_override_json: {
        acp_session_config_source: "saved",
        acp_session_config: [{ id: "model", type: "select", category: "model", value: "old-default" }, fast],
      },
    });
    expect(await repository.sessionConfig("space-1", "session-1", "agent-1")).toEqual([fast]);
    const saved = [{ id: "model", type: "select" as const, category: "model", value: "ops" }];
    await repository.saveSessionConfig("space-1", "session-1", "agent-1", saved);
    expect(await new PgConversationBackendRepository(db.pool).sessionConfig("space-1", "session-1", "agent-1")).toEqual(saved);
    expect(await repository.sessionConfig("other-space", "session-1", "agent-1")).toEqual([]);
    expect(await repository.sessionConfig("space-1", "other-session", "agent-1")).toEqual([]);
    await expect(repository.saveSessionConfig("other-space", "session-1", "agent-1", [])).rejects.toMatchObject({ statusCode: 404 });
    await repository.saveSessionConfig("space-1", "session-1", "agent-1", []);
    expect(await repository.sessionConfig("space-1", "session-1", "agent-1")).toEqual([]);
  });

  it("uses the ACP capability for a Host-owned model without server Provider metadata", async (ctx) => {
    if (!db.available || !repository || !db.pool) return ctx.skip();

    await db.pool.query(
      `UPDATE hosts
          SET capabilities_json = $2::jsonb
        WHERE id = $1`,
      [
        "host-1",
        JSON.stringify({
          installations: {
            claude_code: [{
              id: "managed:1.0.0",
              version: "1.0.0",
              logged_in: true,
              options: {
                config_options: [],
                prompt_capabilities: {
                  image: true,
                  embedded_context: true,
                  resource_link: true,
                },
              },
            }],
          },
        }),
      ],
    );

    await expect(repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
      requested: { runtime_profile_id: "runtime-cli" },
    })).resolves.toMatchObject({
      model_provider_id: null,
      prompt_capabilities: {
        image: true,
        embedded_context: true,
        resource_link: true,
      },
    });
  });

  it("offers ACP model choices from a session-ready native copy without a login", async (ctx) => {
    if (!db.available || !repository) return ctx.skip();
    await db.pool.query("UPDATE agent_runtime_profiles SET runtime_key = 'opencode' WHERE agent_id = 'agent-1'");
    await db.pool.query(
      `UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`,
      ["host-1", JSON.stringify({ installations: { opencode: [{
        id: "managed:1.0.0", version: "1.0.0", logged_in: false,
        options: { session_available: true, config_options: [{
          id: "model", name: "Model", category: "model", type: "select",
          current_value: "vendor/free", options: [{
            value: "vendor/free", name: "Free", description: null, group: null,
          }],
        }] },
      }] } })],
    );
    const options = await repository.listOptions("space-1", "user-1", "agent-1");
    expect(options[0]).toMatchObject({
      runtime_key: "opencode", runtime_name: "OpenCode", is_default: true, usable: true,
      host_name: "Server", runtime_installation: "managed:1.0.0", workspace_name: null,
      session_config_options: [expect.objectContaining({
        category: "model", current_value: "default",
        options: [expect.objectContaining({ value: "default" }), expect.objectContaining({ value: "vendor/free" })],
      })],
    });
  });

  it("keeps initialized configuration snapshots and fails closed when the binding is disabled", async (ctx) => {
    if (!db.available || !repository || !db.pool) return ctx.skip();

    await db.pool.query(
      `UPDATE agent_runtime_profiles
          SET runtime_config_json = '{"effort":"medium","provider":{"vendorApiKey":"legacy-secret","keep":true}}',
              runtime_policy_json = '{"network":"deny","nested":{"credential_profile_id":"legacy-credential","keep":true}}'
        WHERE id = 'runtime-cli'`,
    );

    const binding = await repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
      requested: {
        runtime_profile_id: "runtime-cli",
      },
    });
    expect(binding).toMatchObject({
      runtime_config_json: { effort: "medium", provider: { keep: true } },
      runtime_policy_json: { network: "deny", nested: { keep: true } },
    });
    const persistedBinding = await db.pool.query<{
      runtime_config_snapshot_json: Record<string, unknown>;
      runtime_policy_snapshot_json: Record<string, unknown>;
    }>(
      `SELECT runtime_config_snapshot_json, runtime_policy_snapshot_json
         FROM session_conversation_backends
        WHERE space_id = 'space-1' AND session_id = 'session-1' AND agent_id = 'agent-1'`,
    );
    expect(persistedBinding.rows[0]).toEqual({
      runtime_config_snapshot_json: { effort: "medium", provider: { keep: true } },
      runtime_policy_snapshot_json: { network: "deny", nested: { keep: true } },
    });
    await db.pool.query(
      `INSERT INTO host_threads (
         id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
         container_kind, runtime_key, runtime_installation, status,
         created_by_user_id, created_at, updated_at
       ) VALUES (
         'thread-context', 'space-1', 'host-1', 'managed', 'session-1', 'agent-1',
         'conversation', 'claude_code', 'managed:1.0.0', 'active', 'user-1', now(), now()
       )`,
    );
    await db.pool.query(
      `INSERT INTO conversation_execution_contexts
         (id, space_id, session_id, execution_host_id, primary_workspace_mode,
          state, initialized_at, initialized_by_user_id, created_at, updated_at)
       VALUES ('context-1', 'space-1', 'session-1', 'host-1', 'managed',
          'initialized', now(), 'user-1', now(), now())`,
    );
    await db.pool.query(
      `UPDATE agent_runtime_profiles
          SET runtime_config_json = '{"effort":"high"}',
              runtime_policy_json = '{"network":"allow"}'
        WHERE id = 'runtime-cli'`,
    );
    await expect(repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
    })).resolves.toMatchObject({
      model_name: null,
      runtime_config_json: { effort: "medium", provider: { keep: true } },
      runtime_policy_json: { network: "deny", nested: { keep: true } },
    });
    const agents = new PgAgentRepository(db.pool);
    await agents.updateRuntimeProfile("space-1", "agent-1", "runtime-cli-standby", {
      isDefault: true,
      actorUserId: "user-1",
    });
    await agents.updateRuntimeProfile("space-1", "agent-1", "runtime-cli", {
      isDefault: false,
      enabled: false,
      actorUserId: "user-1",
    });

    await expect(repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
    })).rejects.toEqual(expect.objectContaining({
      name: ConversationBackendError.name,
      statusCode: 409,
      message: "The initialized Conversation Agent runtime binding is missing",
    }));
    expect(binding.runtime_profile_id).toBe("runtime-cli");
  });

  it("reuses a direct Host thread after the direct Conversation is initialized", async (ctx) => {
    if (!db.available || !repository || !db.pool) return ctx.skip();
    const binding = await repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
      requested: { runtime_profile_id: "runtime-cli" },
    });
    await db.pool.query(
      `INSERT INTO conversation_execution_contexts (
         id, space_id, session_id, execution_host_id, primary_workspace_mode,
         state, initialized_at, initialized_by_user_id, created_at, updated_at
       ) VALUES ('context-direct', 'space-1', 'session-1', 'host-1', 'managed',
         'initialized', now(), 'user-1', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO host_threads (
         id, execution_host_id, workspace_mode, agent_id,
         container_kind, container_user_id, runtime_key, runtime_installation,
         status, created_by_user_id, created_at, updated_at
       ) VALUES (
         'thread-direct', 'host-1', 'managed', 'agent-1',
         'direct', 'user-1', 'claude_code', 'managed:1.0.0',
         'active', 'user-1', now(), now())`,
    );

    await expect(repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
    })).resolves.toMatchObject({
      binding_id: binding.binding_id,
      runtime_profile_id: "runtime-cli",
      runtime_key: "claude_code",
    });
  });

  it("shows every member the runtime pinned when the Conversation was initialized", async (ctx) => {
    if (!db.available || !repository || !db.pool) return ctx.skip();
    await repository.resolveBinding({
      space_id: "space-1",
      user_id: "user-1",
      session_id: "session-1",
      agent_id: "agent-1",
      requested: { runtime_profile_id: "runtime-cli" },
    });
    await expect(repository.findBinding("space-1", "user-2", "session-1", "agent-1")).resolves.toBeNull();
    await db.pool.query(
      `INSERT INTO host_threads (
         id, space_id, execution_host_id, workspace_mode, session_id, agent_id,
         container_kind, runtime_key, runtime_installation, status,
         created_by_user_id, created_at, updated_at
       ) VALUES (
         'thread-shared', 'space-1', 'host-1', 'managed', 'session-1', 'agent-1',
         'conversation', 'claude_code', 'managed:1.0.0', 'active', 'user-1', now(), now()
       )`,
    );
    await db.pool.query(
      `INSERT INTO conversation_execution_contexts (
         id, space_id, session_id, execution_host_id, primary_workspace_mode,
         state, initialized_at, initialized_by_user_id, created_at, updated_at
       ) VALUES ('context-shared', 'space-1', 'session-1', 'host-1', 'managed',
         'initialized', now(), 'user-1', now(), now())`,
    );

    await expect(repository.findBinding("space-1", "user-2", "session-1", "agent-1")).resolves.toEqual({
      runtime_profile_id: "runtime-cli",
      runtime_key: "claude_code",
    });
  });

  it("rejects a second turn while another Room member's previous Run is active", async (ctx) => {
    if (!db.available) return ctx.skip();
    const runs = new PgRunRepository(db.pool);
    await runs.createQueuedRun({
      execution_kind: "agent",
      agent_id: "agent-1",
      space_id: "space-1",
      user_id: "user-2",
      mode: "live",
      run_type: "agent",
      trigger_origin: "manual",
      runtime_profile_id: "runtime-cli",
      runtime_profile_selection_source: "explicit",
      session_id: "session-1",
      prompt: "first turn",
      model_override_json: {
        chat_turn: {
          schema_version: "chat_turn.v1",
          user_id: "user-2",
        },
      },
    });

    await expect(new PgConversationRuntimeSessionRepository(db.pool).claimTurn({
      space_id: "space-1",
      session_id: "session-1",
      user_id: "user-1",
    })).rejects.toEqual(expect.objectContaining({
      name: ConversationTurnInProgressError.name,
      statusCode: 409,
    }));
  });

  it.for([
    { status: "failed", chat: true },
    { status: "cancelled", chat: true },
    { status: "orphaned", chat: true },
    { status: "succeeded", chat: false },
  ] as const)("does not strand a conversation behind a $status Run (chat: $chat) without chat_completed", async ({ status, chat }, ctx) => {
    if (!db.available) return ctx.skip();
    const runs = new PgRunRepository(db.pool);
    const queued = await runs.createQueuedRun({
      execution_kind: "agent", agent_id: "agent-1", space_id: "space-1", user_id: "user-1",
      mode: "live", run_type: "agent", trigger_origin: "manual", runtime_profile_id: "runtime-cli",
      runtime_profile_selection_source: "explicit", session_id: "session-1", prompt: "Earlier work",
      model_override_json: chat ? { chat_turn: { schema_version: "chat_turn.v1", user_id: "user-1" } } : {},
    });
    if (status === "succeeded") await new PgRouteDecisionRepository(db.pool).routeRun(queued);
    await runs.markRunTerminal({
      run_id: queued.id, space_id: "space-1", status, output_json: {}, error_json: {},
      exit_code: status === "succeeded" ? 0 : 1, completed_at: new Date().toISOString(),
    });
    await expect(new PgConversationRuntimeSessionRepository(db.pool).claimTurn({
      space_id: "space-1", session_id: "session-1", user_id: "user-1",
    })).resolves.toBeUndefined();
  });


  it("refuses a Conversation backend snapshot the Profile's own CHECKs would refuse", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const refused: Array<{ label: string; mode: string; providerId: string | null; modelName: string | null }> = [
      { label: "an unrecognized backend mode", mode: "proxy_mode", providerId: null, modelName: null },
      { label: "model_provider with no Provider", mode: "model_provider", providerId: null, modelName: "some-model" },
      { label: "model_provider with no model", mode: "model_provider", providerId: "provider-1", modelName: null },
      { label: "model_provider with a blank model", mode: "model_provider", providerId: "provider-1", modelName: "  " },
      { label: "runtime_native carrying a Provider", mode: "runtime_native", providerId: "provider-1", modelName: null },
      { label: "runtime_native carrying a model", mode: "runtime_native", providerId: null, modelName: "some-model" },
    ];
    for (const shape of refused) {
      await expect(db.pool.query(
        `INSERT INTO session_conversation_backends (
           id, space_id, session_id, bound_by_user_id, agent_id, runtime_profile_id,
           runtime_key_snapshot, backend_mode_snapshot, model_name_snapshot,
           model_provider_id_snapshot, runtime_config_snapshot_json,
           runtime_policy_snapshot_json, created_at, updated_at
         ) VALUES ($1,'space-1','session-1','user-1','agent-1','runtime-cli',
           'claude_code',$2,$3,$4,'{}'::jsonb,'{}'::jsonb, now(), now())`,
        [randomUUID(), shape.mode, shape.modelName, shape.providerId],
      ), shape.label).rejects.toMatchObject({ code: "23514" });
    }
  });
});
