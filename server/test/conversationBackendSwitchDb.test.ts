import { runtimeConfig } from "./support/runtimeConfig.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, assert, describe, expect, it, vi } from "vitest";
import type { ConversationBackendCatalog } from "@rainver/protocol";
import { type ServerConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { AgentGroupRunService } from "../src/modules/agentGroups/service.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { ProviderProxyLeaseRegistry, setProviderProxyBaseUrlForProcess } from "../src/modules/providers/proxy/lease.js";
import { __setSameOriginProviderProxyDepsForTests } from "../src/modules/providers/proxy/sameOriginRoute.js";
import { startProviderProxyServer } from "../src/modules/providers/proxy/server.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { acpSessionConfigFromRunOverride, withAcpModelSelection } from "../src/modules/runs/cliConversationProtocol.js";
import { boundAcpModelId, buildRemoteProviderBinding, buildUnboundRuntimeProfile, resolveRemoteRunBinding, resolveRuntimeProfileScope } from "../src/modules/runs/remoteProviderBinding.js";
import { PgRunRepository } from "../src/modules/runs/repository.js";
import { __setConversationModelCatalogForTests } from "../src/modules/sessions/providerConversationModels.js";
import { PgConversationBackendRepository } from "../src/modules/sessions/conversationBackendRepository.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { seedAgentWithVersion, seedRoomManager, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * A conversation keeps the backend it started on when the Agent's Profile is
 * bound to a ModelProvider, until a person switches it. Every step is the real
 * one: the Profile command, the conversation command, admission, routing and
 * the binding the Host frame carries, used against the real Provider proxy. The
 * Provider and its key are synthetic and its upstream is a stub.
 */
const db = useTestDatabase(import.meta.filename);
const INSTALLATION = "managed:2.5.1";
const MODEL = { id: "model", type: "select" as const, category: "model", value: "minimax/native" };
const APPROVAL = { id: "mode", type: "select" as const, category: "mode", value: "ask" };
let space: string, owner: string, project: string, hostId: string, manager: string, worker: string, room: string, session: string;
let proxy: Awaited<ReturnType<typeof startProviderProxyServer>> | undefined;
const upstream = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
let provider: string, home: string, config: ServerConfig, app: ReturnType<typeof buildModuleServer>;
const leases = new ProviderProxyLeaseRegistry();
const profiles = new Map<string, string>();

async function seedAgent(name: string): Promise<string> {
  const agent = randomUUID(), version = randomUUID(), profile = randomUUID();
  await seedAgentWithVersion(db.pool, { agent, version, space, owner, name, seedDefaultRuntimeProfile: false });
  await db.pool.query("UPDATE agent_versions SET risk_level='low' WHERE id=$1", [version]);
  await db.pool.query(`INSERT INTO agent_runtime_profiles(id,space_id,agent_id,name,runtime_key,backend_mode,execution_host_id,workspace_mode,runtime_installation,runtime_config_json,runtime_policy_json,enabled,is_default,created_at,updated_at)
    VALUES($1,$2,$3,'OpenCode','opencode','runtime_native',$4,'managed',$5,'{}','{}',true,true,now(),now())`, [profile, space, agent, hostId, INSTALLATION]);
  profiles.set(agent, profile);
  return agent;
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs", "credentials"], { cascade: true });
  [space, owner, project, hostId, session] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
  home = await mkdtemp(join(tmpdir(), "rainver-backend-switch-"));
  config = runtimeConfig({ ...loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), rainverHome: home, providerProxyListenHost: "127.0.0.1", sandboxRunnerServerHost: "127.0.0.1" });
  upstream.mockClear();
  proxy = await startProviderProxyServer(config, { leaseRegistry: leases, async recordUsageObservation() {}, fetch: upstream });
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await seedServerHost(db.pool, { id: hostId });
  // What an OpenCode 2.x copy reports: no login it could share with an Agent.
  await db.pool.query("UPDATE hosts SET capabilities_json=capabilities_json||$2::jsonb WHERE id=$1", [hostId, JSON.stringify({
    execution_workspaces: { version: 2 },
    installations: { opencode: [{ id: INSTALLATION, version: "2.5.1", logged_in: null, login_unshareable: true, health_check_protocol: "acp",
      options: { session_available: true, config_options: [
        { id: "model", name: "Model", category: "model", type: "select", current_value: "opencode/free", options: [
          { value: "opencode/big-pickle", name: "Big Pickle" },
          { value: "opencode/big-pickle", name: "Duplicate row" },
          { value: "opencode/tidepool-alpha-free", name: "Big Pickle" },
          { value: "opencode/claude-haiku-4-5", name: "Haiku" },
          { value: "minimax/account-model", name: "Account model" },
          { value: "opencode/not-in-catalog", name: "Invented" },
          { value: "opencode/free", name: "Free" },
          { value: "opencode/nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning Free" },
        ] },
        { id: "mode", name: "Mode", category: "mode", type: "select", current_value: "build", options: [{ value: "build", name: "Build" }, { value: "ask", name: "Ask" }] },
      ],
      // The copy's own prices (`opencode serve` /api/model, blank state). Tidepool and
      // Nemotron are unknown to any bundled catalog; `opencode/free` is unpriced despite
      // its name; a priced-free id the ACP probe did not list is not offered.
      native_free_models: ["opencode/big-pickle", "opencode/tidepool-alpha-free", "opencode/nemotron-3.5-lightning-free", "opencode/not-offered-free"],
      } }] },
  })]);
  manager = await seedAgent("Manager");
  worker = await seedAgent("Worker");
  room = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline", [space, project])).rows[0]!.id;
  await seedRoomManager(db.pool, { space, room, agent: manager });
  await db.pool.query(`INSERT INTO room_agent_members(id,space_id,room_id,agent_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())`,
    [randomUUID(), space, room, worker]);
  await db.pool.query(`INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [session, space, project, room]);
  provider = (await resolveProviderCommandStore(config).createProvider(space, owner, {
    name: "Synthetic vendor", provider_type: "openai", base_url: "https://models.invalid/v1", openai_compatible_base_url: "https://models.invalid/v1",
    default_model: "vendor-default", api_key: "sk-synthetic-fixture",
  }) as { id: string }).id;
  app = buildModuleServer(config, [agentsModule, systemActionsModule]);
  __setAuthIdentityForTests({ spaceId: space, userId: owner });
});

afterEach(async () => {
  __setConversationModelCatalogForTests(null);
  __setAuthIdentityForTests(null);
  await app?.close();
  await proxy?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

const identity = () => ({ spaceId: space, userId: owner });
const headers = () => ({ "idempotency-key": randomUUID() });
async function startConversation(sessionId = session) {
  const service = new ConversationExecutionContextService(db.pool);
  const choice = (agent: string) => ({ agent_id: agent, runtime_profile_id: profiles.get(agent)!, runtime_key: "opencode", runtime_installation: INSTALLATION });
  await service.initialize(identity(), sessionId, {
    selection: { execution_host_id: hostId, primary: { kind: "managed" } }, runtime: choice(manager), additional_runtimes: [choice(worker)],
  });
}
/** The owner binds the Agent's Profile to the Provider, through the command the Agent page uses. */
async function bindProfile(agent: string, body: Record<string, unknown> = { backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-a" }) {
  const response = await app.inject({ method: "PATCH", url: `/api/v1/agents/${agent}/runtime-profiles/${profiles.get(agent)}`, payload: body, headers: headers() });
  expect(response.statusCode, response.body).toBe(200);
}
async function catalog(agent: string, sessionId: string, mode: "live" | "local" = "live"): Promise<ConversationBackendCatalog> {
  const response = await app.inject({ method: "GET", url: `/api/v1/agents/${agent}/conversation-backends?session_id=${sessionId}${mode === "local" ? "&catalog=local" : ""}` });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as ConversationBackendCatalog;
}
const adopt = (agent: string, sessionId: string, backend: Record<string, unknown>) => app.inject({
  method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
  payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), adopt_backend: backend },
});
const bound = () => ({ backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-a" });
const loadRun = async (id: string) => (await new PgRunRepository(db.pool, config).getRun(space, id))! as never as Parameters<typeof buildRemoteProviderBinding>[0]["run"];
const runRow = async (id: string) => (await db.pool.query("SELECT to_jsonb(r) AS run FROM runs r WHERE id=$1", [id])).rows[0].run;
const settle = async (id: string, status = "failed") => {
  await db.pool.query("UPDATE runs SET status=$2 WHERE id=$1", [id, status]);
  await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=(SELECT host_task_thread_id FROM runs WHERE id=$1)", [id]);
  await db.pool.query("UPDATE conversation_execution_contexts SET dispatch_lock_id=NULL");
};
async function sendRoom(sessionId = session): Promise<string> {
  const sent = await new RoomService(config, db.pool).sendMessage(identity(), room, sessionId, { content: "Check this." });
  return sent.run_ids[0]!;
}
/** Routing and then exactly what the Host adapter builds for the launch frame. */
async function launchOf(runId: string) {
  await new PgRouteDecisionRepository(db.pool).routeRun(await loadRun(runId) as never);
  const run = await loadRun(runId), binding = await resolveRemoteRunBinding(db.pool, run as never), scope = await resolveRuntimeProfileScope(db.pool, run as never, null);
  const saved = acpSessionConfigFromRunOverride((run as { model_override_json: unknown }).model_override_json, !binding);
  if (!binding) return { provider: null, frame: buildUnboundRuntimeProfile("opencode", scope), selections: saved };
  const built = await buildRemoteProviderBinding({ config, run, hostId, runtimeKey: "opencode", binding, scope, ttlSeconds: 60, leaseRegistry: leases, db: db.pool,
    enforcer: (async () => ({ status: "allow", policy_decision_record_id: null })) as never });
  return { provider: binding.provider_id, frame: built.frame, selections: withAcpModelSelection(saved, built.runtime_model) };
}
const modelOf = (selections: Array<{ category?: string | null; value: unknown }>) => selections.find(option => option.category === "model")?.value;

describe("switching a started conversation's backend (real PostgreSQL)", () => {
  it("keeps a Room conversation and its delegations on the native login until a person switches them, then launches on the Provider", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool), threads = new PgHostThreadRepository(db.pool), backends = new PgConversationBackendRepository(db.pool);
    await startConversation();
    for (const agent of [manager, worker]) await backends.saveSessionConfig(space, session, agent, [MODEL, APPROVAL]);
    const before = await sendRoom();
    const native = await launchOf(before);
    expect(native).toMatchObject({ provider: null, frame: { credential_source: "host_login", login_link: { credential_file: "auth.json" } } });
    expect(modelOf(native.selections)).toBe("minimax/native");
    await settle(before);
    const thread = (await threads.getForConversationAgent(space, session, manager))!;
    await db.pool.query("UPDATE host_threads SET vendor_session_id='native-session',last_session_id=$2,status='active' WHERE id=$1", [thread.id, session]);
    const history = await runRow(before);

    for (const agent of [manager, worker]) await bindProfile(agent);
    // Nobody switched: the preflight, the next turn and its launch stay native.
    const kept = await catalog(manager, session);
    expect(kept.backend_change).toEqual({
      pinned: { backend_mode: "runtime_native", model_provider_id: null, model_name: null, provider_name: null },
      current: { ...bound(), provider_name: "Synthetic vendor" }, blocked: null,
    });
    expect(kept.options[0]!.session_config_options!.some(option => option.category === "model")).toBe(true);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    const stillNative = await sendRoom();
    expect(await launchOf(stillNative)).toMatchObject({ provider: null });
    // A turn in progress keeps its backend; the switch waits for it.
    expect((await adopt(manager, session, bound())).statusCode).toBe(409);
    await settle(stillNative);
    await db.pool.query("UPDATE host_threads SET vendor_session_id='native-session' WHERE id=$1", [thread.id]);

    // The consent is for what was shown: the Profile's model moved since.
    expect((await adopt(manager, session, { ...bound(), model_name: "vendor-b" })).statusCode).toBe(409);
    for (const agent of [manager, worker]) {
      const switched = await adopt(agent, session, bound());
      expect(switched.statusCode, switched.body).toBe(200);
    }
    const fresh = (await threads.getForConversationAgent(space, session, manager))!;
    expect(fresh).toMatchObject({ vendor_session_id: null, status: "session_reset", workspace_mode: thread.workspace_mode });
    expect((await db.pool.query("SELECT retired_vendor_session_ids AS ids FROM host_threads WHERE id=$1", [fresh.id])).rows[0].ids).toContain("native-session");
    // The native model is gone; the approval mode the person chose is not.
    expect(await backends.sessionConfig(space, session, manager)).toEqual([APPROVAL]);
    expect((await catalog(manager, session)).backend_change).toBeUndefined();

    const after = await sendRoom(), launch = await launchOf(after);
    expect(launch).toMatchObject({ provider, frame: { credential_source: "provider_lease", login_link: null } });
    expect(launch.frame.profile_key).toMatch(/\/opencode\/[^/]+\.network$/);
    expect(modelOf(launch.selections)).toBe(boundAcpModelId("opencode", "vendor-a"));
    expect(launch.selections).toContainEqual(expect.objectContaining({ id: "mode", value: "ask" }));
    expect(JSON.stringify(launch.frame)).not.toContain("sk-synthetic-fixture");
    expect((await runRow(after)).model_override_json.host_thread.runtime_session_id ?? null).toBeNull();
    // The lease the frame carries reaches the Provider, with its key added only by the proxy.
    const opencode = JSON.parse(launch.frame.files.find(file => file.relative_path.endsWith(".json"))!.contents) as { provider: Record<string, { options: { baseURL: string; apiKey: string } }> };
    const { options } = Object.values(opencode.provider)[0]!;
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [after]);
    const reply = await fetch(`${options.baseURL}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" }, body: JSON.stringify({ model: "vendor-a", messages: [] }) });
    expect(reply.status, await reply.text()).toBe(200);
    const [url, init] = upstream.mock.calls.at(-1)!;
    expect(String(url)).toMatch(/^https:\/\/models\.invalid\//);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-synthetic-fixture");

    const group = (await db.pool.query("SELECT run_group_id AS id,root_run_id AS root FROM runs WHERE id=$1", [after])).rows[0];
    const child = await new AgentGroupRunService(config, db.pool).spawnChildRun(identity(), {
      space_id: space, group_id: group.id, manager_user_id: owner, requesting_agent_id: manager, target_agent_id: worker,
      parent_run_id: after, root_run_id: group.root ?? after, instruction: "Inspect only", workspace_access: "read",
    });
    expect(await launchOf(child.child_run_id!)).toMatchObject({ provider, frame: { credential_source: "provider_lease", login_link: null } });
    // Runs of the old backend are history.
    expect(await runRow(before)).toEqual(history);
  });

  it("starts a new conversation on the Provider without the native model the Room's defaults still name", async ctx => {
    if (!db.available) return ctx.skip();
    for (const agent of [manager, worker]) await bindProfile(agent);
    await db.pool.query("UPDATE rooms SET conversation_defaults_json=$2::jsonb WHERE id=$1",
      [room, JSON.stringify([{ agent_id: manager, participating: true, runtime_profile_id: profiles.get(manager), session_config: [MODEL, APPROVAL] }])]);
    await startConversation();
    expect((await catalog(manager, session)).backend_change).toBeUndefined();
    const run = await sendRoom(), launch = await launchOf(run);
    expect(launch).toMatchObject({ provider, frame: { login_link: null } });
    expect(modelOf(launch.selections)).toBe(boundAcpModelId("opencode", "vendor-a"));
  });

  it("starts on the Provider although the CLI is signed out on the Host, which still stops a native conversation", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(jsonb_set(capabilities_json,'{installations,opencode,0,logged_in}','false'),
      '{installations,opencode,0,options,session_available}','false') WHERE id=$1`, [hostId]);
    await expect(startConversation()).rejects.toMatchObject({ statusCode: 409 });
    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();
    expect((await new ConversationExecutionContextService(db.pool).preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    expect(await launchOf(await sendRoom())).toMatchObject({ provider });
  });

  it("does not move a direct chat either, and lets its failed turn be retried on the Provider once switched", async ctx => {
    if (!db.available) return ctx.skip();
    const send = async (payload: Record<string, unknown>) => {
      const response = await app.inject({ method: "POST", url: `/api/v1/agents/${manager}/chat`, payload, headers: headers() });
      expect(response.statusCode, response.body).toBe(202);
      return response.json().data as { run_id: string; session_id: string };
    };
    const first = await send({ message: "Hello" });
    await new PgConversationBackendRepository(db.pool).saveSessionConfig(space, first.session_id, manager, [MODEL]);
    expect(await launchOf(first.run_id)).toMatchObject({ provider: null });
    await settle(first.run_id);
    await bindProfile(manager);

    const second = await send({ session_id: first.session_id, message: "Again" });
    expect((await runRow(second.run_id)).model_override_json.workspace.container.kind).toBe("direct");
    expect(await launchOf(second.run_id)).toMatchObject({ provider: null, frame: { login_link: expect.anything() } });
    await settle(second.run_id);
    await db.pool.query("UPDATE host_threads SET vendor_session_id='direct-native',last_session_id=$2 WHERE agent_id=$1 AND container_kind='direct'", [manager, first.session_id]);
    // Another chat of the same Agent shares the Host thread and starts on the current backend.
    const other = await send({ message: "Separate" });
    expect(await launchOf(other.run_id)).toMatchObject({ provider });
    await settle(other.run_id);
    await db.pool.query("UPDATE host_threads SET vendor_session_id='direct-native',last_session_id=$2 WHERE agent_id=$1 AND container_kind='direct'", [manager, first.session_id]);

    expect((await catalog(manager, first.session_id)).backend_change?.blocked).toBeNull();
    expect((await adopt(manager, first.session_id, bound())).statusCode).toBe(200);
    expect((await new PgHostThreadRepository(db.pool).getForDirect(manager, owner))?.vendor_session_id).toBeNull();
    const retried = await app.inject({ method: "POST", url: `/api/v1/agents/${manager}/chat/retry`, payload: { run_id: second.run_id }, headers: headers() });
    expect(retried.statusCode, retried.body).toBe(202);
    const launch = await launchOf(retried.json().data.run_id);
    expect(launch).toMatchObject({ provider, frame: { credential_source: "provider_lease", login_link: null } });
    expect(modelOf(launch.selections)).toBe(boundAcpModelId("opencode", "vendor-a"));
  });

  it("refuses a switch to a Provider the person cannot use, from a person outside the Room, and while the conversation has not started", async ctx => {
    if (!db.available) return ctx.skip();
    expect((await adopt(manager, session, bound())).statusCode).toBe(409);
    await startConversation();
    await bindProfile(manager);
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
    expect((await catalog(manager, session)).backend_change).toMatchObject({ blocked: "provider_unavailable", current: { provider_name: null } });
    expect((await adopt(manager, session, bound())).statusCode).toBe(409);
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1", [provider]);
    const outsider = randomUUID();
    await seedSpaceMember(db.pool, { space, user: outsider });
    __setAuthIdentityForTests({ spaceId: space, userId: outsider });
    expect((await adopt(manager, session, bound())).statusCode).toBe(404);
    expect((await db.pool.query("SELECT backend_mode_snapshot AS mode FROM session_conversation_backends WHERE session_id=$1 AND agent_id=$2", [session, manager])).rows).toEqual([{ mode: "runtime_native" }]);
  });

  it("adopts another copy of the same CLI without moving the conversation to the Provider, while showing the switch beforehand", async ctx => {
    if (!db.available) return ctx.skip();
    await startConversation();
    await bindProfile(manager);
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,opencode}',(capabilities_json#>'{installations,opencode}')||
      jsonb_build_array(jsonb_set(capabilities_json#>'{installations,opencode,0}','{id}','"own"'))) WHERE id=$1`, [hostId]);
    await db.pool.query("UPDATE agent_runtime_profiles SET runtime_installation='own' WHERE id=$1", [profiles.get(manager)]);
    // Before any turn migrates the copy, model settings still expose the pinned binding and the backend switch.
    const beforeTurn = await catalog(manager, session);
    expect(beforeTurn.binding).toEqual({ runtime_profile_id: profiles.get(manager), runtime_key: "opencode" });
    expect(beforeTurn.backend_change).toMatchObject({ blocked: null, current: { ...bound(), provider_name: "Synthetic vendor" } });
    const run = await sendRoom();
    expect(await launchOf(run)).toMatchObject({ provider: null, frame: { credential_source: "host_login" } });
    expect((await runRow(run)).runtime_profile_snapshot_json).toMatchObject({ runtime_installation: "own", backend_mode: "runtime_native" });
    await settle(run);
    expect((await adopt(manager, session, bound())).statusCode).toBe(200);
    expect(await launchOf(await sendRoom())).toMatchObject({ provider });
  });

  it("blocks silent billing changes when the CLI type changes in either direction, matching preflight and explicit switch", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,claude_code}',
      '[{"id":"own","version":"2.1.0","logged_in":true,"health_check_protocol":"acp","options":{"session_available":true,"config_options":[{"id":"model","name":"Model","category":"model","type":"select","current_value":"sonnet","options":[{"value":"sonnet","name":"Sonnet"}]}]}}]'::jsonb) WHERE id=$1`, [hostId]);
    // Start pinned to Provider on opencode.
    await bindProfile(manager);
    await startConversation();
    await new PgConversationBackendRepository(db.pool).saveSessionConfig(space, session, manager, [APPROVAL]);
    // Edit Profile to another CLI (claude_code) AND back to runtime_native: must NOT silently switch billing.
    await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='claude_code',runtime_installation='own',backend_mode='runtime_native',model_provider_id=NULL,model_name=NULL WHERE id=$1`, [profiles.get(manager)]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: false });
    await expect(sendRoom()).rejects.toMatchObject({ statusCode: 409 });
    // Model settings still see the pinned binding and offer the explicit switch.
    const cat = await catalog(manager, session);
    expect(cat.binding).toEqual({ runtime_profile_id: profiles.get(manager), runtime_key: "opencode" });
    expect(cat.backend_change).toMatchObject({
      pinned: { backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-a" },
      current: { backend_mode: "runtime_native", model_provider_id: null, model_name: null },
      blocked: null,
    });
    expect((await adopt(manager, session, { backend_mode: "runtime_native", model_provider_id: null, model_name: null })).statusCode).toBe(200);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    // Changing CLI type clears old CLI session config options too.
    expect(await new PgConversationBackendRepository(db.pool).sessionConfig(space, session, manager)).toEqual([]);
    const run = await sendRoom();
    await new PgRouteDecisionRepository(db.pool).routeRun(await loadRun(run) as never);
    expect((await runRow(run)).runtime_profile_snapshot_json).toMatchObject({ runtime_key: "claude_code", runtime_installation: "own", backend_mode: "runtime_native" });
    await settle(run);

    // Reverse direction (native claude_code -> provider opencode): preflight and send both require confirmation.
    await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='opencode',runtime_installation=$2,backend_mode='model_provider',model_provider_id=$3,model_name='vendor-a' WHERE id=$1`, [profiles.get(manager), INSTALLATION, provider]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: false });
    await expect(sendRoom()).rejects.toMatchObject({ statusCode: 409 });
    expect((await catalog(manager, session)).backend_change).toMatchObject({ blocked: null, current: { ...bound(), provider_name: "Synthetic vendor" } });
    expect((await adopt(manager, session, bound())).statusCode).toBe(200);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    expect(await launchOf(await sendRoom())).toMatchObject({ provider, frame: { credential_source: "provider_lease", login_link: null } });
  });

  it("blocks switching back to a signed-out CLI, blocks a direct chat copy change, and blocks preflight when a pinned Provider is revoked", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    // Start Room on Provider while CLI is signed out.
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(jsonb_set(capabilities_json,'{installations,opencode,0,logged_in}','false'),
      '{installations,opencode,0,options,session_available}','false') WHERE id=$1`, [hostId]);
    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();
    // Revoke the pinned Provider's Space grant: preflight must reflect it.
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: false });
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1", [provider]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    // Edit Profile back to runtime_native while CLI is signed out: catalog must report runtime_unavailable, matching adopt 409.
    await bindProfile(manager, { backend_mode: "runtime_native", model_provider_id: null, model_name: null });
    expect((await catalog(manager, session)).backend_change).toMatchObject({ blocked: "runtime_unavailable" });
    expect((await adopt(manager, session, { backend_mode: "runtime_native", model_provider_id: null, model_name: null })).statusCode).toBe(409);

    // Direct chat outside a Project whose Profile also changed installation: catalog reports runtime_unavailable and adopt returns 409.
    const sent = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { message: "Hi" }, headers: headers() });
    expect(sent.statusCode, sent.body).toBe(202);
    const direct = sent.json().data as { run_id: string; session_id: string };
    await settle(direct.run_id);
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,opencode}',(capabilities_json#>'{installations,opencode}')||
      jsonb_build_array(jsonb_set(capabilities_json#>'{installations,opencode,0}','{id}','"own"'))) WHERE id=$1`, [hostId]);
    await db.pool.query("UPDATE agent_runtime_profiles SET runtime_installation='own',backend_mode='model_provider',model_provider_id=$2,model_name='vendor-b' WHERE id=$1", [profiles.get(worker), provider]);
    expect((await catalog(worker, direct.session_id)).backend_change).toMatchObject({ blocked: "runtime_unavailable" });
    expect((await adopt(worker, direct.session_id, { backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-b" })).statusCode).toBe(409);
  });

  it("serializes concurrent switch requests cleanly without duplicate events", async ctx => {
    if (!db.available) return ctx.skip();
    await startConversation();
    await bindProfile(manager);
    const [first, second] = await Promise.all([
      adopt(manager, session, bound()),
      adopt(manager, session, bound()),
    ]);
    expect([first.statusCode, second.statusCode]).toEqual([200, 200]);
    const events = await db.pool.query(
      `SELECT count(*)::int AS n FROM messages WHERE space_id=$1 AND session_id=$2 AND role='system' AND metadata_json->>'execution_event'='execution_agent_runtime_changed'`,
      [space, session],
    );
    expect(events.rows[0].n).toBe(1);
    expect((await catalog(manager, session)).backend_change).toBeUndefined();
  });

  it("chooses another model of the same service and generates through the paired host without a typed proxy address", async ctx => {
    if (!db.available) return ctx.skip();
    const saveModel = (agent: string, sessionId: string, model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), session_config: [
        { id: "model", type: "select", category: "model", value: model }, APPROVAL,
      ] },
    });
    try {
      await db.pool.query("UPDATE model_providers SET capabilities_json=$2::jsonb WHERE id=$1", [provider, JSON.stringify({ models: ["vendor-a", "vendor-b"] })]);
      for (const agent of [manager, worker]) await bindProfile(agent);
      await startConversation();
      for (const agent of [manager, worker]) expect((await adopt(agent, session, bound())).statusCode).toBe(200);
      const options = (await catalog(manager, session)).options[0]!.session_config_options ?? [];
      const models = options.find(option => option.id === "model" && option.type === "select");
      expect(models && models.type === "select" ? models.options.map(choice => choice.value).sort() : []).toEqual(["vendor-a", "vendor-b", "vendor-default"]);
      expect(JSON.stringify(options)).not.toContain("opencode/free");
      expect(JSON.stringify(options)).not.toContain("opencode/big-pickle");
      expect(options.some(option => option.id === "mode")).toBe(true);
      const forged = await saveModel(manager, session, "gpt-4o");
      expect(forged.statusCode).toBe(422);
      for (const agent of [manager, worker]) expect((await saveModel(agent, session, "vendor-b")).statusCode).toBe(200);
      expect((await db.pool.query<{ model_name: string }>("SELECT model_name FROM agent_runtime_profiles WHERE id=$1", [profiles.get(manager)])).rows[0]!.model_name).toBe("vendor-a");

      const runId = await sendRoom();
      expect(modelOf((await launchOf(runId)).selections)).toBe(boundAcpModelId("opencode", "vendor-b"));
      await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [runId]);
      const group = (await db.pool.query<{ id: string; root: string | null }>("SELECT run_group_id AS id, root_run_id AS root FROM runs WHERE id=$1", [runId])).rows[0]!;
      const child = await new AgentGroupRunService(config, db.pool).spawnChildRun(identity(), {
        space_id: space, group_id: group.id, manager_user_id: owner, requesting_agent_id: manager, target_agent_id: worker,
        parent_run_id: runId, root_run_id: group.root ?? runId, instruction: "Inspect only", workspace_access: "read",
      });
      expect(modelOf((await launchOf(child.child_run_id!)).selections)).toBe(boundAcpModelId("opencode", "vendor-b"));

      await db.pool.query("UPDATE hosts SET kind='remote', owner_user_id=$2, provider_proxy_base_url=NULL WHERE id=$1", [hostId, owner]);
      config = runtimeConfig({ ...config, frontendUrl: "https://space.example.com" });
      setProviderProxyBaseUrlForProcess("http://server:8021", null);
      const launch = await launchOf(runId);
      expect(modelOf(launch.selections)).toBe(boundAcpModelId("opencode", "vendor-b"));
      expect(JSON.stringify(launch.frame)).not.toContain("sk-synthetic-fixture");
      const opencode = JSON.parse(launch.frame.files.find(file => file.relative_path.endsWith(".json"))!.contents) as {
        model: string;
        provider: Record<string, { options: { baseURL: string; apiKey: string } }>;
      };
      expect(opencode.model).toBe(boundAcpModelId("opencode", "vendor-b"));
      const endpoint = Object.values(opencode.provider)[0]!.options;
      expect(endpoint.baseURL.startsWith("https://space.example.com/api/v1/provider-proxy/")).toBe(true);
      expect(endpoint.baseURL).not.toContain(":8021");

      __setSameOriginProviderProxyDepsForTests({
        leaseRegistry: leases,
        fetch: upstream,
        resolveUsageAttribution: async (input) => ({
          owner_user_id: owner, visibility: "private", access_level: "full",
          source_resource_type: input.source_resource_type ?? null, source_resource_id: input.source_resource_id ?? null,
          project_folder_id: null, project_id: null, grant_snapshots: [],
        }),
        async recordUsageObservation() {},
      });
      const leaseUrl = new URL(endpoint.baseURL);
      const reply = await app.inject({
        method: "POST", url: `${leaseUrl.pathname}/chat/completions`,
        headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": "application/json" },
        payload: { model: "vendor-b", messages: [] },
      });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.body).not.toContain("sk-synthetic-fixture");
      expect(new Headers(upstream.mock.calls.at(-1)![1]?.headers).get("authorization")).toBe("Bearer sk-synthetic-fixture");

      await db.pool.query("UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE space_id=$1 AND session_id=$3 AND agent_id=$4",
        [space, JSON.stringify([{ id: "model", type: "select", category: "model", value: "vendor-a" }]), session, manager]);
      expect(modelOf((await launchOf(runId)).selections)).toBe(boundAcpModelId("opencode", "vendor-b"));

      const other = randomUUID();
      await db.pool.query(`INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [other, space, project, room]);
      await startConversation(other);
      for (const agent of [manager, worker]) expect((await adopt(agent, other, bound())).statusCode).toBe(200);
      expect(modelOf((await launchOf(await sendRoom(other))).selections)).toBe(boundAcpModelId("opencode", "vendor-a"));

      const release = async () => {
        await db.pool.query(
          "UPDATE runs SET status='failed' WHERE space_id=$1 AND status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency')",
          [space],
        );
        await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE space_id=$1", [space]);
        await db.pool.query("UPDATE conversation_execution_contexts SET dispatch_lock_id=NULL WHERE space_id=$1", [space]);
      };
      await release();
      const elsewhere = (await resolveProviderCommandStore(config).createProvider(space, owner, {
        name: "Other service", provider_type: "openai", base_url: "https://models.invalid/v1", openai_compatible_base_url: "https://models.invalid/v1",
        default_model: "other-only", api_key: "sk-other-fixture",
      }) as { id: string }).id;
      await db.pool.query("UPDATE model_providers SET capabilities_json=$2::jsonb WHERE id=$1", [elsewhere, JSON.stringify({ models: ["other-only"] })]);
      await db.pool.query("UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE space_id=$1 AND session_id=$3 AND agent_id=$4",
        [space, JSON.stringify([APPROVAL]), session, manager]);
      await bindProfile(manager, { backend_mode: "model_provider", model_provider_id: elsewhere, model_name: "other-only" });
      const stayed = await launchOf(await sendRoom());
      expect(stayed.provider).toBe(provider);
      expect(modelOf(stayed.selections)).toBe(boundAcpModelId("opencode", "vendor-a"));
      expect(JSON.stringify(stayed.frame)).not.toContain("other-only");
      expect(JSON.stringify(stayed.frame)).not.toContain("sk-other-fixture");

      await release();
      await db.pool.query("UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE space_id=$1 AND session_id=$3 AND agent_id=$4",
        [space, JSON.stringify([{ id: "model", type: "select", category: "model", value: "vendor-b" }, APPROVAL]), session, manager]);
      await db.pool.query("UPDATE model_providers SET capabilities_json=$2::jsonb WHERE id=$1", [provider, JSON.stringify({ models: ["vendor-a"] })]);
      const withdrawn = await sendRoom();
      await expect(launchOf(withdrawn)).rejects.toThrow(/Conversation settings/);
      await expect(launchOf(withdrawn)).rejects.toMatchObject({ code: "provider_model_not_offered" });
      expect(modelOf(acpSessionConfigFromRunOverride((await loadRun(withdrawn)).model_override_json, true))).toBe("vendor-b");
      expect(modelOf((await new PgConversationBackendRepository(db.pool).sessionConfig(space, session, manager)))).toBe("vendor-b");
      await expect(launchOf(runId)).rejects.toMatchObject({ code: "provider_model_not_offered" });

      await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
      const revoked = await catalog(manager, session);
      expect(revoked.options[0]!.usable).toBe(false);
      expect(revoked.options[0]!.session_config_options?.some(option => option.category === "model")).toBe(false);
      expect(JSON.stringify(revoked.options[0]!.session_config_options ?? [])).not.toContain("vendor-");
      const deniedSave = await saveModel(manager, session, "vendor-a");
      expect(deniedSave.statusCode, deniedSave.body).toBe(409);
      expect(deniedSave.body).toContain("Conversation settings");
      expect(modelOf(await new PgConversationBackendRepository(db.pool).sessionConfig(space, session, manager))).toBe("vendor-b");
      await expect(launchOf(withdrawn)).rejects.toMatchObject({ code: "conversation_model_provider_unavailable" });
      await release();
      await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1", [elsewhere]);
      await bindProfile(manager, { backend_mode: "model_provider", model_provider_id: elsewhere, model_name: "other-only" });
      expect((await adopt(manager, session, { backend_mode: "model_provider", model_provider_id: elsewhere, model_name: "other-only" })).statusCode).toBe(200);
      const moved = await launchOf(await sendRoom());
      expect(moved.provider).toBe(elsewhere);
      expect(modelOf(moved.selections)).toBe(boundAcpModelId("opencode", "other-only"));
    } finally {
      __setSameOriginProviderProxyDepsForTests(null);
    }
  });

  it("keeps a live MiniMax model through initialize, reopen, dispatch and an unavailable catalog", async ctx => {
    if (!db.available) return ctx.skip();
    const liveModel = { id: "model", type: "select" as const, category: "model", value: "MiniMax-M2.7" };
    const choice = (agent: string) => ({ agent_id: agent, runtime_profile_id: profiles.get(agent)!, runtime_key: "opencode", runtime_installation: INSTALLATION });
    const modelValues = async (repository: PgConversationBackendRepository) => {
      const options = (await repository.listOptions(space, owner, manager, project))[0]?.session_config_options ?? [];
      const model = options.find(option => option.category === "model" && option.type === "select");
      return model && model.type === "select" ? model.options.map(item => item.value) : [];
    };
    const liveCatalog = vi.fn(async () => ({ models: ["MiniMax-M2", "MiniMax-M2.7"], source: "live" as const }));
    __setConversationModelCatalogForTests(liveCatalog);
    await db.pool.query(
      `UPDATE model_providers SET provider_type='minimax', default_model='MiniMax-M2', capabilities_json=$2::jsonb,
        config_json = config_json || '{"claude_compatible_base_url":"https://models.invalid/anthropic"}'::jsonb WHERE id=$1`,
      [provider, JSON.stringify({ models: ["MiniMax-M2"] })],
    );
    for (const agent of [manager, worker]) await bindProfile(agent, { backend_mode: "model_provider", model_provider_id: provider, model_name: "MiniMax-M2" });
    expect(await modelValues(new PgConversationBackendRepository(db.pool, config))).toEqual(expect.arrayContaining(["MiniMax-M2", "MiniMax-M2.7"]));
    expect(await modelValues(new PgConversationBackendRepository(db.pool))).not.toContain("MiniMax-M2.7");
    await db.pool.query("UPDATE rooms SET conversation_defaults_json=$2::jsonb WHERE id=$1", [room, JSON.stringify([
      { agent_id: manager, participating: true, runtime_profile_id: profiles.get(manager), session_config: [liveModel, APPROVAL] },
      { agent_id: worker, participating: true, runtime_profile_id: profiles.get(worker), session_config: [liveModel, APPROVAL] },
    ])]);
    const service = new ConversationExecutionContextService(db.pool, config);
    await service.initialize(identity(), session, {
      selection: { execution_host_id: hostId, primary: { kind: "managed" } }, runtime: choice(manager), additional_runtimes: [choice(worker)],
    });
    const backends = new PgConversationBackendRepository(db.pool, config);
    expect(modelOf(await backends.sessionConfig(space, session, manager))).toBe("MiniMax-M2.7");
    expect((await backends.sessionConfig(space, session, manager)).find(item => item.category === "mode")?.value).toBe("ask");
    const opened = (await catalog(manager, session)).options[0]!.session_config_options ?? [];
    const openedModels = opened.find(option => option.id === "model" && option.type === "select");
    expect(openedModels && openedModels.type === "select" ? openedModels.options.map(item => item.value) : []).toEqual(expect.arrayContaining(["MiniMax-M2", "MiniMax-M2.7"]));
    expect(opened.some(option => option.id === "mode")).toBe(true);
    expect(liveCatalog).toHaveBeenCalled();
    liveCatalog.mockClear();
    const { summary } = await service.preflight(identity(), session);
    expect(summary.can_send).toBe(true);
    expect(summary.runtimes.find(runtime => runtime.agent_id === manager)?.session_config).toContainEqual(liveModel);
    const local = await catalog(manager, session, "local");
    expect(modelOf(local.session_config ?? [])).toBe("MiniMax-M2.7");
    expect(local.binding).toMatchObject({ runtime_profile_id: profiles.get(manager) });
    expect(liveCatalog).not.toHaveBeenCalled();
    await catalog(manager, session);
    expect(liveCatalog).toHaveBeenCalled();
    expect(modelOf(await backends.sessionConfig(space, session, manager))).toBe("MiniMax-M2.7");

    const saveModel = (agent: string, sessionId: string, model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), session_config: [
        { id: "model", type: "select", category: "model", value: model }, APPROVAL,
      ] },
    });
    expect((await saveModel(manager, session, "MiniMax-M2")).statusCode).toBe(200);
    expect(modelOf(await backends.sessionConfig(space, session, manager))).toBe("MiniMax-M2");
    expect((await backends.sessionConfig(space, session, manager)).find(item => item.category === "mode")?.value).toBe("ask");
    expect((await saveModel(manager, session, "MiniMax-M2.7")).statusCode).toBe(200);
    expect((await saveModel(worker, session, "MiniMax-M2.7")).statusCode).toBe(200);

    const runId = await sendRoom();
    const launch = await launchOf(runId);
    expect(launch.provider).toBe(provider);
    expect(modelOf(launch.selections)).toBe(boundAcpModelId("opencode", "MiniMax-M2.7"));
    expect(launch.selections).toContainEqual(expect.objectContaining({ id: "mode", value: "ask" }));
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [runId]);
    const group = (await db.pool.query<{ id: string; root: string | null }>("SELECT run_group_id AS id, root_run_id AS root FROM runs WHERE id=$1", [runId])).rows[0]!;
    const child = await new AgentGroupRunService(config, db.pool).spawnChildRun(identity(), {
      space_id: space, group_id: group.id, manager_user_id: owner, requesting_agent_id: manager, target_agent_id: worker,
      parent_run_id: runId, root_run_id: group.root ?? runId, instruction: "Inspect only", workspace_access: "read",
    });
    expect(modelOf((await launchOf(child.child_run_id!)).selections)).toBe(boundAcpModelId("opencode", "MiniMax-M2.7"));
    await settle(runId);
    await settle(child.child_run_id!);

    const sent = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { message: "Hi" }, headers: headers() });
    expect(sent.statusCode, sent.body).toBe(202);
    const direct = sent.json().data as { run_id: string; session_id: string };
    await settle(direct.run_id);
    expect((await saveModel(worker, direct.session_id, "MiniMax-M2.7")).statusCode).toBe(200);
    const again = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { session_id: direct.session_id, message: "Again" }, headers: headers() });
    expect(again.statusCode, again.body).toBe(202);
    expect(modelOf((await launchOf(again.json().data.run_id)).selections)).toBe(boundAcpModelId("opencode", "MiniMax-M2.7"));
    await settle(again.json().data.run_id);

    __setConversationModelCatalogForTests(async () => { throw new Error("catalog timeout"); });
    expect(modelOf(await backends.sessionConfig(space, session, manager))).toBe("MiniMax-M2.7");
    expect(await modelValues(backends)).toEqual(["MiniMax-M2"]);
    const blocked = await sendRoom();
    await expect(launchOf(blocked)).rejects.toThrow(/Conversation settings/);
    await expect(launchOf(blocked)).rejects.toMatchObject({ code: "provider_model_unverified" });
    expect(modelOf(acpSessionConfigFromRunOverride((await loadRun(blocked)).model_override_json, true))).toBe("MiniMax-M2.7");
    await settle(blocked);
    expect((await saveModel(manager, session, "MiniMax-M2")).statusCode).toBe(200);
    expect(modelOf((await launchOf(await sendRoom())).selections)).toBe(boundAcpModelId("opencode", "MiniMax-M2"));
  });

  it("keeps the service catalog separate from OpenCode free models and switches only this conversation", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    const threads = new PgHostThreadRepository(db.pool);
    const switchSource = (agent: string, sessionId: string, source: "native_free" | "service", model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), model_source: { source, model, ...(source === "service" ? { provider_id: provider } : {}) } },
    });
    const saveModel = (agent: string, sessionId: string, model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), session_config: [
        { id: "model", type: "select", category: "model", value: model }, APPROVAL,
      ] },
    });
    const snapshotOf = async (agent: string, sessionId: string) => (await db.pool.query<{
      backend_mode: string; model_provider_id: string | null; model_name: string | null; session_config_json: Array<{ id?: string; category?: string; value?: string }>;
    }>(
      `SELECT backend_mode_snapshot AS backend_mode, model_provider_id_snapshot AS model_provider_id,
              model_name_snapshot AS model_name, session_config_json
         FROM session_conversation_backends WHERE space_id=$1 AND session_id=$2 AND agent_id=$3`,
      [space, sessionId, agent],
    )).rows[0]!;
    const profileOf = async (agent: string) => (await db.pool.query<{ backend_mode: string; model_provider_id: string; model_name: string }>(
      "SELECT backend_mode, model_provider_id, model_name FROM agent_runtime_profiles WHERE id=$1",
      [profiles.get(agent)],
    )).rows[0]!;
    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();
    const other = randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [other, space, project, room]);
    await startConversation(other);
    expect((await saveModel(manager, session, "vendor-a")).statusCode).toBe(200);
    const opened = (await catalog(manager, session)).options[0]!;
    const serviceModels = opened.session_config_options?.find(option => option.category === "model");
    expect(serviceModels && serviceModels.type === "select" ? serviceModels.options.map(choice => choice.value) : []).toEqual(["vendor-a", "vendor-default"]);
    expect(JSON.stringify(opened.session_config_options)).not.toContain("opencode/");
    expect(opened.model_sources).toMatchObject({
      current: "service",
      service: { provider_name: "Synthetic vendor", unavailable: null },
      native_free: { unavailable: null },
    });
    // Probe order, so the last free model is the menu's last entry.
    expect(opened.model_sources!.native_free!.models.map(model => model.value))
      .toEqual(["opencode/big-pickle", "opencode/tidepool-alpha-free", "opencode/nemotron-3.5-lightning-free"]);
    expect(opened.model_sources!.native_free!.models.filter(model => model.value === "opencode/big-pickle")).toHaveLength(1);
    for (const refused of ["opencode/big-pickle", "opencode/claude-haiku-4-5", "minimax/account-model", "opencode/free"]) {
      expect((await saveModel(manager, session, refused)).statusCode, refused).toBe(422);
    }
    for (const refused of ["opencode/claude-haiku-4-5", "minimax/account-model", "opencode/not-in-catalog", "opencode/free", "opencode/not-offered-free", "vendor-a"]) {
      expect((await switchSource(manager, session, "native_free", refused)).statusCode, refused).toBe(422);
      expect((await snapshotOf(manager, session)).backend_mode).toBe("model_provider");
    }

    const running = await sendRoom();
    const stamped = await launchOf(running);
    expect(stamped.provider).toBe(provider);
    expect(stamped.frame.credential_source).toBe("provider_lease");
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [running]);
    const { operationRuntime } = await import("../src/modules/systemActions/operations/runtime.js");
    const { runActor } = await import("../src/modules/systemActions/operations/actor.js");
    const runtime = await operationRuntime(config);
    const actor = await runActor(db.pool, await loadRun(running) as never);
    const hidden = await runtime.execute("conversation.session_config.save", {
      session_id: session, agent_id: manager, runtime_profile_id: profiles.get(manager),
      model_source: { source: "native_free", model: "opencode/big-pickle" },
    }, actor, randomUUID(), randomUUID());
    expect(hidden.http_status).toBe(404);
    expect((await switchSource(manager, session, "native_free", "opencode/big-pickle")).statusCode).toBe(409);
    expect((await runRow(running)).runtime_profile_snapshot_json.backend_mode).toBe("model_provider");
    expect((await snapshotOf(manager, session)).backend_mode).toBe("model_provider");
    await settle(running);

    const thread = (await threads.getForConversationAgent(space, session, manager))!;
    await db.pool.query("UPDATE host_threads SET vendor_session_id='api-session', status='active' WHERE id=$1", [thread.id]);
    expect((await switchSource(manager, session, "native_free", "opencode/big-pickle")).statusCode).toBe(200);
    const moved = await snapshotOf(manager, session);
    expect(moved).toMatchObject({ backend_mode: "runtime_native", model_provider_id: null, model_name: null });
    expect(moved.session_config_json).toEqual(expect.arrayContaining([
      expect.objectContaining({ category: "model", value: "opencode/big-pickle" }),
      expect.objectContaining({ id: "mode", value: "ask" }),
    ]));
    expect(await profileOf(manager)).toMatchObject({ backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-a" });
    expect((await threads.getForConversationAgent(space, session, manager))!.vendor_session_id).toBeNull();
    expect((await snapshotOf(worker, session)).backend_mode).toBe("model_provider");
    expect((await snapshotOf(manager, other)).backend_mode).toBe("model_provider");
    expect((await catalog(manager, session)).backend_change).toBeUndefined();
    const reopened = (await catalog(manager, session)).options[0]!;
    expect(reopened.model_sources?.current).toBe("native_free");
    const model = reopened.session_config_options?.find(option => option.category === "model");
    assert(model?.type === "select");
    expect(model.options.map(choice => choice.value))
      .toEqual(["opencode/big-pickle", "opencode/tidepool-alpha-free", "opencode/nemotron-3.5-lightning-free"]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    const freeRun = await sendRoom();
    const freeLaunch = await launchOf(freeRun);
    expect(freeLaunch.provider).toBeNull();
    expect(freeLaunch.frame).toMatchObject({ credential_source: "host_login", env: {}, files: [] });
    expect(JSON.stringify(freeLaunch.frame)).not.toMatch(/sk-|provider_lease|vendor-a/);
    expect(modelOf(freeLaunch.selections)).toBe("opencode/big-pickle");
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [freeRun]);
    const group = (await db.pool.query<{ id: string; root: string | null }>("SELECT run_group_id AS id, root_run_id AS root FROM runs WHERE id=$1", [freeRun])).rows[0]!;
    const child = await new AgentGroupRunService(config, db.pool).spawnChildRun(identity(), {
      space_id: space, group_id: group.id, manager_user_id: owner, requesting_agent_id: manager, target_agent_id: worker,
      parent_run_id: freeRun, root_run_id: group.root ?? freeRun, instruction: "Inspect only", workspace_access: "read",
    });
    const delegated = await launchOf(child.child_run_id!);
    expect(delegated.provider).toBe(provider);
    expect(delegated.frame.credential_source).toBe("provider_lease");
    await settle(freeRun);
    await settle(child.child_run_id!);

    const sent = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { message: "Hi" }, headers: headers() });
    expect(sent.statusCode, sent.body).toBe(202);
    const direct = sent.json().data as { run_id: string; session_id: string };
    await settle(direct.run_id);
    expect((await snapshotOf(worker, direct.session_id)).backend_mode).toBe("model_provider");
    const directThread = (await threads.getForDirect(worker, owner))!;
    await db.pool.query("UPDATE host_threads SET vendor_session_id='direct-api', last_session_id=$2 WHERE id=$1", [directThread.id, direct.session_id]);
    expect((await switchSource(worker, direct.session_id, "native_free", "opencode/tidepool-alpha-free")).statusCode).toBe(200);
    expect((await snapshotOf(worker, direct.session_id)).backend_mode).toBe("runtime_native");
    expect((await snapshotOf(worker, session)).backend_mode).toBe("model_provider");
    expect((await snapshotOf(manager, session)).backend_mode).toBe("runtime_native");
    expect((await threads.getForDirect(worker, owner))!.vendor_session_id).toBeNull();
    const again = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { session_id: direct.session_id, message: "Free" }, headers: headers() });
    expect(again.statusCode, again.body).toBe(202);
    const directLaunch = await launchOf(again.json().data.run_id);
    expect(directLaunch.provider).toBeNull();
    expect(modelOf(directLaunch.selections)).toBe("opencode/tidepool-alpha-free");
    await settle(again.json().data.run_id);
    const otherRun = await sendRoom(other);
    expect((await launchOf(otherRun)).provider).toBe(provider);
    await settle(otherRun);

    await db.pool.query("UPDATE host_threads SET vendor_session_id='free-session', status='active' WHERE id=$1", [thread.id]);
    expect((await switchSource(manager, session, "native_free", "opencode/tidepool-alpha-free")).statusCode).toBe(200);
    expect((await threads.getForConversationAgent(space, session, manager))!.vendor_session_id).toBe("free-session");
    const events = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM messages WHERE space_id=$1 AND session_id=$2 AND role='system' AND metadata_json->>'execution_event'='execution_model_source_changed'`,
      [space, session],
    );
    expect(events.rows[0]!.n).toBe(1);
    await db.pool.query("UPDATE agent_runtime_profiles SET model_name='vendor-b' WHERE id=$1", [profiles.get(manager)]);
    expect((await catalog(manager, session)).backend_change?.current.model_name).toBe("vendor-b");
    await db.pool.query("UPDATE agent_runtime_profiles SET model_name='vendor-a' WHERE id=$1", [profiles.get(manager)]);
    expect((await catalog(manager, session)).backend_change).toBeUndefined();
  });

  it("switches back only after a fresh service check and does not fall back when that service is revoked", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    const switchSource = (agent: string, sessionId: string, source: "native_free" | "service", model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), model_source: { source, model, ...(source === "service" ? { provider_id: provider } : {}) } },
    });
    await db.pool.query("UPDATE model_providers SET capabilities_json=$2::jsonb WHERE id=$1", [provider, JSON.stringify({ models: ["vendor-a", "vendor-b"] })]);
    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();
    const first = await sendRoom();
    await settle(first);
    expect((await switchSource(manager, session, "native_free", "opencode/big-pickle")).statusCode).toBe(200);
    expect((await switchSource(worker, session, "native_free", "opencode/big-pickle")).statusCode).toBe(200);
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    expect((await switchSource(manager, session, "service", "vendor-b")).statusCode).toBe(409);
    expect((await db.pool.query<{ mode: string }>(
      "SELECT backend_mode_snapshot AS mode FROM session_conversation_backends WHERE session_id=$1 AND agent_id=$2",
      [session, manager],
    )).rows[0]!.mode).toBe("runtime_native");
    const stayed = await sendRoom();
    expect((await launchOf(stayed)).provider).toBeNull();
    await settle(stayed);
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1", [provider]);
    expect((await switchSource(manager, session, "service", "not-offered")).statusCode).toBe(422);
    expect((await switchSource(manager, session, "service", "vendor-b")).statusCode).toBe(200);
    const restored = (await db.pool.query<{ mode: string; provider_id: string; model_name: string; config: Array<{ category?: string; value?: string }> }>(
      `SELECT backend_mode_snapshot AS mode, model_provider_id_snapshot AS provider_id, model_name_snapshot AS model_name, session_config_json AS config
         FROM session_conversation_backends WHERE session_id=$1 AND agent_id=$2`,
      [session, manager],
    )).rows[0]!;
    expect(restored).toMatchObject({ mode: "model_provider", provider_id: provider, model_name: "vendor-a" });
    expect(restored.config).toEqual(expect.arrayContaining([expect.objectContaining({ category: "model", value: "vendor-b" })]));
    expect((await db.pool.query<{ model_name: string }>("SELECT model_name FROM agent_runtime_profiles WHERE id=$1", [profiles.get(manager)])).rows[0]!.model_name).toBe("vendor-a");
    const billedRun = await sendRoom();
    const billed = await launchOf(billedRun);
    expect(billed.provider).toBe(provider);
    expect(billed.frame.credential_source).toBe("provider_lease");
    expect(modelOf(billed.selections)).toBe(boundAcpModelId("opencode", "vendor-b"));
    await settle(billedRun);
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: false });
    const escaped = await switchSource(manager, session, "native_free", "opencode/big-pickle");
    expect(escaped.statusCode, escaped.body).toBe(200);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    const after = await sendRoom();
    expect((await launchOf(after)).provider).toBeNull();
    expect(modelOf((await launchOf(after)).selections)).toBe("opencode/big-pickle");
    await db.pool.query(
      `UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,opencode,0,options,config_options,0,options}', $2::jsonb) WHERE id=$1`,
      [hostId, JSON.stringify([
        { value: "opencode/big-pickle", name: "Only free" },
        { value: "opencode/claude-haiku-4-5", name: "Haiku" },
      ])],
    );
    const single = (await catalog(manager, session)).options[0]!.model_sources!.native_free!.models;
    expect(single).toEqual([{ value: "opencode/big-pickle", name: "Only free" }]);
  });

  it("uses the copy's own prices for a free model no bundled catalog knows, and offers none when the Host does not report prices", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    const switchSource = (source: "native_free" | "service", model: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${manager}/conversation-session-config`, headers: headers(),
      payload: { session_id: session, runtime_profile_id: profiles.get(manager), model_source: { source, model, ...(source === "service" ? { provider_id: provider } : {}) } },
    });
    const reportPrices = (value: unknown) => db.pool.query(
      value === undefined
        ? "UPDATE hosts SET capabilities_json=capabilities_json #- '{installations,opencode,0,options,native_free_models}' WHERE id=$1"
        : "UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,opencode,0,options,native_free_models}',$2::jsonb) WHERE id=$1",
      value === undefined ? [hostId] : [hostId, JSON.stringify(value)],
    );
    const leases = async () => (await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM runs WHERE session_id=$1 AND runtime_profile_snapshot_json->>'backend_mode'='model_provider'", [session],
    )).rows[0]!.n;
    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();

    // The menu's last free entry, unknown to any bundled price catalog.
    const last = "opencode/nemotron-3.5-lightning-free";
    expect((await catalog(manager, session)).options[0]!.model_sources!.native_free!.models.at(-1)?.value).toBe(last);
    expect((await switchSource("native_free", last)).statusCode).toBe(200);
    const reopened = (await catalog(manager, session)).options[0]!;
    const select = reopened.session_config_options?.find(option => option.category === "model");
    assert(select?.type === "select");
    expect(select.options.at(-1)?.value).toBe(last);
    expect((await db.pool.query<{ value: string }>(
      `SELECT item->>'value' AS value FROM session_conversation_backends, jsonb_array_elements(session_config_json) item
        WHERE session_id=$1 AND agent_id=$2 AND item->>'category'='model'`, [session, manager],
    )).rows[0]!.value).toBe(last);
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    const freeRun = await sendRoom();
    const launched = await launchOf(freeRun);
    expect(launched.provider).toBeNull();
    expect(launched.frame.credential_source).toBe("host_login");
    expect(modelOf(launched.selections)).toBe(last);
    await settle(freeRun);
    const billedBefore = await leases();

    // An older Host daemon (no field) or a failed read (null): nothing is free,
    // the saved free model is not sent, and the turn does not fall back to the service.
    for (const report of [undefined, null] as const) {
      await reportPrices(report);
      const sources = (await catalog(manager, session)).options[0]!.model_sources!;
      expect(sources.native_free).toEqual({ models: [], unavailable: "prices_unverified" });
      expect((await service.preflight(identity(), session)).summary.can_send).toBe(false);
      await expect(sendRoom()).rejects.toThrow(/free model/);
      expect((await switchSource("native_free", "opencode/big-pickle")).statusCode).toBe(422);
    }
    expect(await leases()).toBe(billedBefore);

    // The copy now prices that model (or stopped offering it free): the explicit choice expires.
    await reportPrices(["opencode/big-pickle"]);
    expect((await service.preflight(identity(), session)).summary.can_send).toBe(false);
    await expect(sendRoom()).rejects.toThrow(/free model/);
    expect(await leases()).toBe(billedBefore);
    expect((await switchSource("native_free", "opencode/big-pickle")).statusCode).toBe(200);
    expect((await service.preflight(identity(), session)).summary.can_send).toBe(true);
    const repicked = await sendRoom();
    expect((await launchOf(repicked)).provider).toBeNull();
    expect(modelOf((await launchOf(repicked)).selections)).toBe("opencode/big-pickle");
    await settle(repicked);

    // Going back to the service still needs its explicit confirmation.
    expect((await switchSource("service", "vendor-a")).statusCode).toBe(200);
    const billed = await sendRoom();
    expect((await launchOf(billed)).provider).toBe(provider);
    await settle(billed);
  });

  it("binds a shown service to its confirmation and keeps an explicit free model through ordinary saves and the next send", async ctx => {
    if (!db.available) return ctx.skip();
    const service = new ConversationExecutionContextService(db.pool);
    const other = (await resolveProviderCommandStore(config).createProvider(space, owner, {
      name: "Other vendor", provider_type: "openai", base_url: "https://models.invalid/v1", openai_compatible_base_url: "https://models.invalid/v1",
      default_model: "vendor-a", api_key: "sk-synthetic-other",
    }) as { id: string }).id;
    const nativeSession = randomUUID();
    await db.pool.query(`INSERT INTO sessions(id,space_id,project_id,room_id,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [nativeSession, space, project, room]);
    await startConversation(nativeSession);
    const save = (agent: string, sessionId: string, session_config: unknown[]) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), session_config },
    });
    const confirm = (agent: string, sessionId: string, source: "native_free" | "service", model: string, providerId?: string) => app.inject({
      method: "PUT", url: `/api/v1/agents/${agent}/conversation-session-config`, headers: headers(),
      payload: { session_id: sessionId, runtime_profile_id: profiles.get(agent), model_source: { source, model, ...(providerId ? { provider_id: providerId } : {}) } },
    });
    const modelConfig = async (agent: string, sessionId: string) => (await db.pool.query<{ value: string | null }>(
      `SELECT item->>'value' AS value FROM session_conversation_backends, jsonb_array_elements(session_config_json) item
        WHERE space_id=$1 AND session_id=$2 AND agent_id=$3 AND item->>'category'='model'`,
      [space, sessionId, agent],
    )).rows[0]?.value ?? null;
    const snapshotProvider = async (agent: string, sessionId: string) => (await db.pool.query<{ provider_id: string | null; mode: string }>(
      `SELECT model_provider_id_snapshot AS provider_id, backend_mode_snapshot AS mode
         FROM session_conversation_backends WHERE space_id=$1 AND session_id=$2 AND agent_id=$3`,
      [space, sessionId, agent],
    )).rows[0]!;

    expect((await save(manager, nativeSession, [{ id: "model", type: "select", category: "model", value: "opencode/claude-haiku-4-5" }])).statusCode).toBe(200);
    expect(await modelConfig(manager, nativeSession)).toBe("opencode/claude-haiku-4-5");
    expect((await save(manager, nativeSession, [])).statusCode).toBe(200);
    expect(await modelConfig(manager, nativeSession)).toBeNull();

    for (const agent of [manager, worker]) await bindProfile(agent);
    await startConversation();
    expect((await confirm(manager, session, "native_free", "opencode/big-pickle")).statusCode).toBe(200);
    expect((await confirm(worker, session, "native_free", "opencode/tidepool-alpha-free")).statusCode).toBe(200);
    expect((await save(manager, session, [])).statusCode).toBe(200);
    expect(await modelConfig(manager, session)).toBe("opencode/big-pickle");
    expect((await save(manager, session, [{ id: "mode", type: "select", category: "mode", value: "ask" }])).statusCode).toBe(200);
    expect(await modelConfig(manager, session)).toBe("opencode/big-pickle");
    expect((await db.pool.query<{ value: string }>(
      `SELECT item->>'value' AS value FROM session_conversation_backends, jsonb_array_elements(session_config_json) item
        WHERE session_id=$1 AND agent_id=$2 AND item->>'category'='mode'`,
      [session, manager],
    )).rows[0]!.value).toBe("ask");
    const refusedModel = await save(manager, session, [{ id: "model", type: "select", category: "model", value: "opencode/claude-haiku-4-5" }]);
    expect(refusedModel.statusCode).toBe(422);
    expect(await modelConfig(manager, session)).toBe("opencode/big-pickle");
    expect((await service.preflight(identity(), session)).summary).toMatchObject({ can_send: true });
    const freeRun = await sendRoom();
    expect(modelOf((await launchOf(freeRun)).selections)).toBe("opencode/big-pickle");
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [freeRun]);
    const group = (await db.pool.query<{ id: string; root: string | null }>("SELECT run_group_id AS id, root_run_id AS root FROM runs WHERE id=$1", [freeRun])).rows[0]!;
    const child = await new AgentGroupRunService(config, db.pool).spawnChildRun(identity(), {
      space_id: space, group_id: group.id, manager_user_id: owner, requesting_agent_id: manager, target_agent_id: worker,
      parent_run_id: freeRun, root_run_id: group.root ?? freeRun, instruction: "Inspect only", workspace_access: "read",
    });
    const delegated = await launchOf(child.child_run_id!);
    expect(delegated.provider).toBeNull();
    expect(modelOf(delegated.selections)).toBe("opencode/tidepool-alpha-free");
    await settle(freeRun);
    await settle(child.child_run_id!);

    const sent = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { message: "Hi" }, headers: headers() });
    expect(sent.statusCode, sent.body).toBe(202);
    const direct = sent.json().data as { run_id: string; session_id: string };
    await settle(direct.run_id);
    expect((await confirm(worker, direct.session_id, "native_free", "opencode/tidepool-alpha-free")).statusCode).toBe(200);
    expect((await save(worker, direct.session_id, [])).statusCode).toBe(200);
    expect(await modelConfig(worker, direct.session_id)).toBe("opencode/tidepool-alpha-free");
    const again = await app.inject({ method: "POST", url: `/api/v1/agents/${worker}/chat`, payload: { session_id: direct.session_id, message: "Free" }, headers: headers() });
    expect(again.statusCode, again.body).toBe(202);
    expect(modelOf((await launchOf(again.json().data.run_id)).selections)).toBe("opencode/tidepool-alpha-free");
    await settle(again.json().data.run_id);

    const shown = (await catalog(manager, session)).options[0]!.model_sources!.service!.provider_id;
    expect(shown).toBe(provider);
    await bindProfile(manager, { backend_mode: "model_provider", model_provider_id: other, model_name: "vendor-a" });
    const stale = await confirm(manager, session, "service", "vendor-a", provider);
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.body).toContain("Refresh");
    expect(await snapshotProvider(manager, session)).toMatchObject({ mode: "runtime_native", provider_id: null });
    expect(await modelConfig(manager, session)).toBe("opencode/big-pickle");
    expect((await confirm(manager, session, "service", "vendor-a", other)).statusCode).toBe(200);
    expect(await snapshotProvider(manager, session)).toMatchObject({ mode: "model_provider", provider_id: other });
    const billed = await sendRoom();
    expect((await launchOf(billed)).provider).toBe(other);
    await settle(billed);

    expect((await confirm(manager, session, "native_free", "opencode/big-pickle")).statusCode).toBe(200);
    await bindProfile(worker, { backend_mode: "model_provider", model_provider_id: provider, model_name: "vendor-a" });
    expect((await confirm(worker, session, "service", "vendor-a", provider)).statusCode).toBe(200);
    await bindProfile(worker, { backend_mode: "model_provider", model_provider_id: other, model_name: "vendor-a" });
    const retarget = await confirm(worker, session, "service", "vendor-a", other);
    expect(retarget.statusCode, retarget.body).toBe(409);
    expect(await snapshotProvider(worker, session)).toMatchObject({ mode: "model_provider", provider_id: provider });
    expect((await confirm(worker, session, "service", "vendor-default", provider)).statusCode).toBe(200);
    expect(await snapshotProvider(worker, session)).toMatchObject({ provider_id: provider });
    expect(await modelConfig(worker, session)).toBe("vendor-default");
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1", [provider]);
    const unauthorized = await confirm(worker, session, "service", "vendor-a", provider);
    expect(unauthorized.statusCode).toBe(409);
    expect(await modelConfig(worker, session)).toBe("vendor-default");
    expect(await snapshotProvider(worker, session)).toMatchObject({ provider_id: provider });
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1", [provider]);

    await db.pool.query(
      `UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,opencode,0,options,config_options,0,options}', $2::jsonb) WHERE id=$1`,
      [hostId, JSON.stringify([{ value: "opencode/tidepool-alpha-free", name: "Still free" }, { value: "opencode/claude-haiku-4-5", name: "Haiku" }])],
    );
    expect((await service.preflight(identity(), session)).summary.can_send).toBe(false);
    await expect(sendRoom()).rejects.toThrow(/free model/);
    const wiped = await save(manager, session, []);
    expect(wiped.statusCode).toBe(422);
    expect(await modelConfig(manager, session)).toBe("opencode/big-pickle");
    expect((await save(manager, session, [{ id: "model", type: "select", category: "model", value: "opencode/tidepool-alpha-free" }])).statusCode).toBe(200);
    expect((await service.preflight(identity(), session)).summary.can_send).toBe(true);
    const replaced = await sendRoom();
    expect(modelOf((await launchOf(replaced)).selections)).toBe("opencode/tidepool-alpha-free");
    await settle(replaced);
    expect((await confirm(manager, session, "service", "vendor-a", other)).statusCode).toBe(200);
    expect(await snapshotProvider(manager, session)).toMatchObject({ provider_id: other });
  });
});
