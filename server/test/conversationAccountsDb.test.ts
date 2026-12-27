import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CLI_ACCOUNT_AUTO_DEFAULTS, type CliAccountChoice, type CliAccountChoiceSave, type ConversationAccountModel, type ConversationBackendOption, type IdleSummarySave, type SystemActionId,
} from "@rainver/protocol";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { runtimeConfig } from "./support/runtimeConfig.js";
import { attentionBaseline } from "../src/modules/agentAttention/snapshot.js";
import { registerAgentHandoffExecutors } from "../src/modules/agentGroups/sessionHandoff.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { normalizeHostCapabilities } from "../src/modules/hosts/capabilities.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { refreshHostUsage } from "../src/modules/hosts/usageService.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { RuntimeContextPolicyRepository } from "../src/modules/policy/runtimeContextPolicyRepository.js";
import { syncBuiltinPrompts } from "../src/modules/prompts/builtins.js";
import { conversationAgentAccounts } from "../src/modules/rooms/conversationAgentAccounts.js";
import { summarizeIdleConversations } from "../src/modules/rooms/idleSummary.js";
import { releaseHeldRuns } from "../src/modules/rooms/quotaGate.js";
import { RoomRosterService } from "../src/modules/rooms/rosterService.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { withDbTransaction } from "../src/modules/routeUtils/common.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { finalizeChatTurn } from "../src/modules/runs/chatTurnFinalizer.js";
import { PgRunRepository, type RunRecord } from "../src/modules/runs/repository.js";
import { SUBSCRIPTION_QUOTA_EXHAUSTED } from "../src/modules/runs/retryPolicy.js";
import { PgRunSupervisor } from "../src/modules/runs/supervisor.js";
import { PgConversationBackendRepository } from "../src/modules/sessions/conversationBackendRepository.js";
import { effectiveAccountChoice } from "../src/modules/sessions/accountChoice.js";
import { ConversationExecutionContextService } from "../src/modules/sessions/executionContextService.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import type { SystemActionExecutor } from "../src/modules/systemActions/gateway.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { conversationMarks, openConversation } from "./support/conversationReading.js";
import {
  ensureDefaultRuntimeProfile, seedAgentWithVersion, seedConversationMessages, seedRoomManager, seedSpaceMember, seedSpaceOwnerProject,
} from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Which account a Room conversation's next turn runs on, what it opens with
 * there, and the idle summary, through the real save command and dispatch.
 * Only the CLI process is absent: a turn's end is written as settlement does.
 */
const SPACE = randomUUID(), OWNER = randomUUID(), MEMBER = randomUUID(), PROJECT = randomUUID(), AGENT = randomUUID(), HOST = randomUUID();
const A = "aaaaaaaaaa", B = "bbbbbbbbbb";
const db = useTestDatabase(import.meta.filename);
const identity = { spaceId: SPACE, userId: OWNER };
let home: string, app: FastifyInstance | undefined, rooms: RoomService, room: string, session: string, profile: string;

const auto = (over: Partial<Extract<CliAccountChoice, { mode: "auto" }>> = {}): CliAccountChoice => ({ mode: "auto", accounts: ["default", A], ...CLI_ACCOUNT_AUTO_DEFAULTS, ...over });
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home });

beforeAll(async () => { home = await mkdtemp(join(tmpdir(), "rainver-accounts-")); });
afterAll(async () => { await rm(home, { recursive: true, force: true }); });
beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "hosts", "machines", "jobs"], { cascade: true });
  await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT, spaceType: "team" });
  await seedSpaceMember(db.pool, { space: SPACE, user: MEMBER, role: "member" });
  await db.pool.query("INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), SPACE, PROJECT, MEMBER]);
  await db.pool.query("INSERT INTO machines (id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES ($1,$2,'laptop','laptop',now(),now())", [HOST, OWNER]);
  const copy = { version: "2.1.0", logged_in: true, options: null, health_check_protocol: "acp" };
  const capabilities = normalizeHostCapabilities({
    host_command_receipts: 1, execution_workspaces: { version: 2 }, native_accounts: { protocol: 1, supported: true, runtimes: ["claude_code"] },
    installations: { claude_code: [{ id: "own", ...copy },
      { id: `own~${A}`, ...copy, native_account: { id: A, label: "YJ", disabled: false } },
      { id: `own~${B}`, ...copy, logged_in: false, native_account: { id: B, label: "Old", disabled: false } }] },
  });
  await db.pool.query(`INSERT INTO hosts (id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,last_heartbeat_at,created_at,updated_at)
    VALUES ($1,$2,$1,'laptop','remote','linux_native','online',$3::jsonb,now(),now(),now())`, [HOST, OWNER, JSON.stringify(capabilities)]);
  await seedAgentWithVersion(db.pool, { space: SPACE, owner: OWNER, agent: AGENT, version: randomUUID(), seedDefaultRuntimeProfile: false });
  profile = await ensureDefaultRuntimeProfile(db.pool, { agent: AGENT, space: SPACE, runtimeKey: "claude_code", executionHostId: HOST, runtimeInstallation: "own", workspaceMode: "managed" });
  await new RuntimeContextPolicyRepository(db.pool).write(identity, "space", SPACE, { base_version_id: null, policy: { constraints: {}, preferences: {} }, reason: "test" });
  await syncBuiltinPrompts(db.pool, resolve(process.cwd(), "..", "catalog"));
  room = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline", [SPACE, PROJECT])).rows[0]!.id;
  await seedRoomManager(db.pool, { space: SPACE, room, agent: AGENT });
  await db.pool.query("INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now()) ON CONFLICT DO NOTHING", [randomUUID(), SPACE, room, MEMBER]);
  session = await conversation();
  rooms = new RoomService(runtimeConfig(config()), db.pool);
  app = buildModuleServer(config(), [agentsModule, systemActionsModule]);
  __setAuthIdentityForTests(identity);
  vi.spyOn(sharedHostConnectionRegistry, "isOnline").mockReturnValue(true);
});
afterEach(async () => { vi.restoreAllMocks(); __setAuthIdentityForTests(null); await app?.close(); app = undefined; });

async function conversation() {
  const created = await new PgSessionRepository(db.pool).createRoomConversation({ space_id: SPACE, room_id: room, project_id: PROJECT, project_folder_id: null, title: "Parser", metadata: {} });
  await new ConversationExecutionContextService(db.pool).initialize(identity, created.id, {
    selection: { execution_host_id: HOST, primary: { kind: "managed" } },
    runtime: { agent_id: AGENT, runtime_profile_id: profile, runtime_key: "claude_code", runtime_installation: "own" },
  });
  return created.id;
}
async function save(body: {  account_choice?: CliAccountChoiceSave; account_model?: ConversationAccountModel; idle_summary?: IdleSummarySave }, target = session) {
  const response = await app!.inject({ method: "POST", url: "/api/v1/actions/conversation.session_config.save", headers: { "idempotency-key": randomUUID() },
    payload: { agent_id: AGENT, session_id: target, ...body } });
  return response;
}
const choose = async (choice: CliAccountChoice | null, asDefault = false) => {
  const response = await save({ account_choice: { choice, ...(asDefault ? { scope: "cli", save_as_default: true } : {}) } });
  expect(response.statusCode, response.body).toBe(200);
};
const usage = (installation: string, used: number) => db.pool.query(
  `INSERT INTO host_runtime_usage (host_id,runtime_key,installation,quota_json,checked_at) VALUES ($1,'claude_code',$2,$3::jsonb,now())
   ON CONFLICT (host_id,runtime_key,installation) DO UPDATE SET quota_json=EXCLUDED.quota_json, checked_at=EXCLUDED.checked_at`,
  [HOST, installation, JSON.stringify({ available: true, session_pct: used, session_resets: new Date(Date.now() + 3600_000).toISOString(), week_pct: null, week_resets: null, error: null })]);

async function send(content: string, target = session): Promise<RunRecord> {
  const { run_ids } = await rooms.sendMessage(identity, room, target, { content, backends: [{ agent_id: AGENT, runtime_profile_id: profile }] });
  return launch(run_ids[0]!);
}
async function launch(runId: string): Promise<RunRecord> {
  const runs = new PgRunRepository(db.pool, runtimeConfig(config()));
  await new PgRouteDecisionRepository(db.pool).routeRun((await runs.getAgentRun(SPACE, runId))!);
  await runs.markRunRunning({ run_id: runId, space_id: SPACE, started_at: new Date().toISOString() });
  return (await runs.getRun(SPACE, runId))!;
}
async function finish(run: RunRecord, vendor: string, options: { minutesAgo?: number; tokens?: number; reply?: string } = {}) {
  await db.pool.query("UPDATE runs SET status='succeeded', ended_at=now()-make_interval(mins=>$2), updated_at=now()-make_interval(mins=>$2) WHERE id=$1", [run.id, options.minutesAgo ?? 0]);
  const host = (run.model_override_json as { host_thread: { identity_digest: string } }).host_thread;
  await withDbTransaction(db.pool, tx => new PgHostThreadRepository(tx).settleRunOutcome(run.host_task_thread_id!, { lastRunId: run.id, vendorSessionId: vendor, sessionReset: false, landed: true,
    identity: { digest: host.identity_digest, sent: true }, contextWindow: { used: options.tokens ?? 50_000, size: 1_000_000 } }));
  if (options.reply) await seedConversationMessages(db.pool, { space: SPACE, session: run.session_id!, messages: [{ id: randomUUID(), role: "assistant", senderAgentId: AGENT, content: options.reply, runId: run.id }] });
  await new PgRunRepository(db.pool).appendRunEvent({ run_id: run.id, space_id: SPACE, event_type: "chat_completed", status: "succeeded" });
}
const threadOf = async (run: RunRecord) => (await new PgHostThreadRepository(db.pool).getById(run.host_task_thread_id!))!;
const resumed = (run: RunRecord) => (run.model_override_json as { host_thread: { runtime_session_id: string | null } }).host_thread.runtime_session_id;
/** What each account lists. */
async function models(byInstallation: Record<string, string[]>) {
  const capabilities = (await db.pool.query("SELECT capabilities_json FROM hosts WHERE id=$1", [HOST])).rows[0]!.capabilities_json;
  for (const copy of capabilities.installations.claude_code) copy.options = { config_options: [{ id: "model", name: "Model", description: null, category: "model", type: "select", current_value: "small",
    options: (byInstallation[copy.id] ?? []).map(value => ({ value, name: value, description: null, group: null })) }] };
  await db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1", [HOST, JSON.stringify(normalizeHostCapabilities(capabilities))]);
}
async function writeSummary(run: RunRecord, goal: string) {
  const executors = new Map<SystemActionId, SystemActionExecutor>();
  registerAgentHandoffExecutors(executors, config(), run);
  await executors.get("handoff.write" as SystemActionId)!({ goal, decisions: "Keep the public API.", next_step: "Write the tests." },
    { actor: { type: "agent", space_id: SPACE }, visibility: "agent_tool" });
}
const summaryRuns = async () => (await db.pool.query<{ id: string; trigger_origin: string }>(
  "SELECT id, trigger_origin FROM runs WHERE session_id=$1 AND model_override_json->'chat_turn'->>'kind'='handoff' ORDER BY created_at", [session])).rows;

describe("which account the next turn uses", () => {
  it("moves to the account a person names, tells the new session what was said, and returns to the earlier session", async ctx => {
    if (!db.available) return ctx.skip();
    const first = await send("Refactor the parser.");
    expect((await threadOf(first)).runtime_installation).toBe("own");
    await finish(first, "session-own", { reply: "The tokenizer is split out." });

    await choose({ mode: "fixed", account: A });
    const second = await send("Now the tests.");
    expect((await threadOf(second)).runtime_installation).toBe(`own~${A}`);
    expect(resumed(second)).toBeNull();
    expect(second.prompt).toContain("Refactor the parser.");
    expect(second.prompt).toContain("The tokenizer is split out.");
    // The launch runs the copy the route names, so the route follows the choice too.
    expect((await db.pool.query("SELECT runtime_profile_snapshot_json->>'runtime_installation' AS installation FROM runs WHERE id=$1", [second.id])).rows[0]!.installation).toBe(`own~${A}`);
    await finish(second, "session-yj", { reply: "Tests written." });

    await choose({ mode: "fixed", account: "default" });
    const third = await send("Document it.");
    expect(third.host_task_thread_id).toBe(first.host_task_thread_id);
    expect(resumed(third)).toBe("session-own");
    expect(third.prompt).toContain("Tests written.");
    expect(third.prompt).not.toContain("The tokenizer is split out.");
    // The Agent's own runtime setting is untouched by any of it.
    expect((await db.pool.query("SELECT runtime_installation FROM agent_runtime_profiles WHERE id=$1", [profile])).rows[0]!.runtime_installation).toBe("own");
  });

  it("stays on a warm account under automatic choice, and evens accounts out once the cache has cooled", async ctx => {
    if (!db.available) return ctx.skip();
    await usage("own", 80); await usage(`own~${A}`, 5);
    await choose({ mode: "fixed", account: "default" });
    const first = await send("Refactor the parser.");
    await finish(first, "session-own");
    await choose(auto());
    const warm = await send("Continue.");
    expect(warm.host_task_thread_id).toBe(first.host_task_thread_id);
    await finish(warm, "session-own", { minutesAgo: 70 });
    const cooled = await send("Back again.");
    expect((await threadOf(cooled)).runtime_installation).toBe(`own~${A}`);
  });

  it("starts a new conversation on the roomier ticked account through the person's default, and never on one not ticked", async ctx => {
    if (!db.available) return ctx.skip();
    await usage("own", 80); await usage(`own~${A}`, 5);
    await choose(auto(), true);
    const other = await conversation();
    expect((await threadOf(await send("A new piece of work.", other))).runtime_installation).toBe(`own~${A}`);
    await choose(auto({ accounts: ["default"] }), true);
    expect((await threadOf(await send("Another one.", await conversation()))).runtime_installation).toBe("own");
  });

  describe("one choice for every Agent on a CLI", () => {
    const OTHER = randomUUID();
    const forCli = async (choice: CliAccountChoice | null, asDefault = false) => {
      const response = await save({ account_choice: { scope: "cli", choice, ...(asDefault ? { save_as_default: true } : {}) } });
      expect(response.statusCode, response.body).toBe(200);
    };
    /** Another Agent of the Room, on the machine's own copy unless told otherwise. */
    async function join(agent = OTHER, installation = "own", over: { backendMode?: "model_provider" } = {}) {
      await seedAgentWithVersion(db.pool, { space: SPACE, owner: OWNER, agent, version: randomUUID(), seedDefaultRuntimeProfile: false });
      const id = await ensureDefaultRuntimeProfile(db.pool, { agent, space: SPACE, runtimeKey: "claude_code", executionHostId: HOST, runtimeInstallation: installation, workspaceMode: "managed" });
      if (over.backendMode) {
        const provider = randomUUID();
        await db.pool.query(`INSERT INTO model_providers(id,space_id,owner_user_id,name,provider_type,base_url,enabled,capabilities_json,config_json,created_at,updated_at)
          VALUES($1,$2,$3,'Local','ollama','http://localhost:11434',TRUE,'{}','{}',now(),now())`, [provider, SPACE, OWNER]);
        await db.pool.query("UPDATE agent_runtime_profiles SET backend_mode=$2, model_provider_id=$3, model_name='small' WHERE id=$1", [id, over.backendMode, provider]);
      }
      await db.pool.query("INSERT INTO room_agent_members (id,space_id,room_id,agent_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), SPACE, room, agent]);
    }
    const effective = (agentId: string) => effectiveAccountChoice(db.pool, { spaceId: SPACE, sessionId: session, agentId, hostId: HOST, runtimeKey: "claude_code" });

    it("holds for the Agents there and the ones that join later, and runs their next turn", async ctx => {
      if (!db.available) return ctx.skip();
      await forCli({ mode: "fixed", account: A });
      await join();
      const read = await conversationAgentAccounts(db.pool, SPACE, session, OWNER);
      expect(read.map(entry => [entry.agent_id, entry.source, entry.cli_choice, entry.accounts.find(account => account.in_use)?.account])).toEqual(
        [AGENT, OTHER].map(agent => [agent, "cli", { mode: "fixed", account: A }, A]));
      expect((await threadOf(await send("Go."))).runtime_installation).toBe(`own~${A}`);
    });

    it("gives way to one Agent's own choice, which follows the CLI again once removed", async ctx => {
      if (!db.available) return ctx.skip();
      await join();
      await choose(auto());
      await forCli(auto({ accounts: [A, "default"], strategy: "saver", keep_max_pct: 80 }));
      // The accounts are the Agent's own; how to choose among them is the CLI's.
      expect(await effective(AGENT)).toMatchObject({ source: "conversation", choice: { accounts: ["default", A], strategy: "saver", keep_max_pct: 80 } });
      expect(await effective(OTHER)).toMatchObject({ source: "cli", choice: { accounts: [A, "default"] } });
      // Set aside for the CLI, the person's default gives no rules either.
      await forCli(auto({ strategy: "rotate" }), true);
      await forCli(null);
      expect(await effective(AGENT)).toMatchObject({ source: "conversation", choice: { strategy: "balanced" } });
      expect((await save({ account_choice: { choice: auto(), save_as_default: true } })).statusCode).toBe(422);
      await choose({ mode: "fixed", account: A });
      await forCli({ mode: "fixed", account: "default" });
      expect((await threadOf(await send("Go."))).runtime_installation).toBe(`own~${A}`);
      await choose(null);
      expect(await effective(AGENT)).toMatchObject({ source: "cli", choice: { mode: "fixed", account: "default" } });
    });

    it("can be set aside here while the person's default goes on elsewhere", async ctx => {
      if (!db.available) return ctx.skip();
      await forCli(auto(), true);
      await forCli(null);
      expect(await effective(AGENT)).toMatchObject({ source: "cli", choice: null });
      const other = await conversation();
      expect(await effectiveAccountChoice(db.pool, { spaceId: SPACE, sessionId: other, agentId: AGENT, hostId: HOST, runtimeKey: "claude_code" })).toMatchObject({ source: "default", choice: auto() });
    });

    it("reaches neither another copy of the CLI, whose logins are others, nor an Agent on a model Provider", async ctx => {
      if (!db.available) return ctx.skip();
      const MANAGED = randomUUID(), PROVIDER = randomUUID();
      await join(MANAGED, "managed:2.1.0");
      await join(PROVIDER, "own", { backendMode: "model_provider" });
      await forCli({ mode: "fixed", account: A });
      expect(await effective(AGENT)).toMatchObject({ source: "cli" });
      for (const agent of [MANAGED, PROVIDER]) expect(await effective(agent)).toMatchObject({ source: "agent", choice: null });
    });

    it("does not take one Agent's accounts to another copy of its CLI", async ctx => {
      if (!db.available) return ctx.skip();
      await choose({ mode: "fixed", account: A });
      expect(await effective(AGENT)).toMatchObject({ source: "conversation" });
      await db.pool.query("UPDATE agent_runtime_profiles SET runtime_installation='managed:2.1.0' WHERE id=$1", [profile]);
      expect(await effective(AGENT)).toMatchObject({ source: "agent", choice: null });
    });

    it("reads what was saved per Agent before: accounts stay its own, and no account means it follows a choice made since", async ctx => {
      if (!db.available) return ctx.skip();
      const before = (choice: CliAccountChoice | null) => db.pool.query("UPDATE sessions SET metadata_json=jsonb_set(metadata_json,'{account_choice}',jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1",
        [session, AGENT, JSON.stringify({ user_id: OWNER, slot: `${HOST}:claude_code`, choice })]);
      await before({ mode: "fixed", account: A });
      expect(await effective(AGENT)).toMatchObject({ source: "conversation", choice: { mode: "fixed", account: A } });
      await before(null);
      await db.pool.query("UPDATE sessions SET metadata_json=metadata_json-'cli_account_choice' WHERE id=$1", [session]);
      expect(await effective(AGENT)).toMatchObject({ source: "agent", choice: null });
      await forCli({ mode: "fixed", account: "default" });
      expect(await effective(AGENT)).toMatchObject({ source: "cli", choice: { mode: "fixed", account: "default" } });
    });

    it("sets the idle summary for the CLI, over what one Agent had", async ctx => {
      if (!db.available) return ctx.skip();
      await join();
      const setting = { enabled: true, min_tokens: 300_000 };
      await db.pool.query("UPDATE sessions SET metadata_json=jsonb_build_object('idle_summary',jsonb_build_object($2::text,$3::jsonb)) WHERE id=$1", [session, OTHER, JSON.stringify({ enabled: false, min_tokens: 50_000 })]);
      expect((await save({ idle_summary: { setting } })).statusCode).toBe(200);
      expect((await conversationAgentAccounts(db.pool, SPACE, session, OWNER)).map(entry => entry.idle_summary)).toEqual([setting, setting]);
    });
  });

  it("carries nothing from before the person started the Agent over", async ctx => {
    if (!db.available) return ctx.skip();
    await finish(await send("The secret plan."), "session-own", { reply: "Noted the plan." });
    await new RoomRosterService(db.pool).resetAgentContext(identity, room, AGENT);
    await choose({ mode: "fixed", account: A });
    const next = await send("Something else.");
    expect(next.prompt).not.toContain("The secret plan.");
    expect(next.prompt).not.toContain("Noted the plan.");
  });

  it("lets only the Host's owner choose, and only an account that can run", async ctx => {
    if (!db.available) return ctx.skip();
    // The code, not the English detail, is what the panel words for the reader.
    const unusable = await save({ account_choice: { choice: { mode: "fixed", account: B } } });
    expect([unusable.statusCode, unusable.json().error.metadata.code], unusable.body).toEqual([409, "account_unusable"]);
    const gone = await save({ account_choice: { choice: { mode: "fixed", account: "cccccccccc" } } });
    expect([gone.statusCode, gone.json().error.metadata.code], gone.body).toEqual([422, "account_gone"]);
    __setAuthIdentityForTests({ spaceId: SPACE, userId: MEMBER });
    expect((await save({ account_choice: { choice: { mode: "fixed", account: A } } })).statusCode).toBeGreaterThanOrEqual(400);
    expect(await conversationAgentAccounts(db.pool, SPACE, session, MEMBER)).toEqual([]);
    expect((await db.pool.query("SELECT metadata_json->'account_choice' AS choice FROM sessions WHERE id=$1", [session])).rows[0]!.choice).toBeNull();
  });

  it("shows an account its vendor wants verified with the way there, and never chooses it by itself", async ctx => {
    if (!db.available) return ctx.skip();
    const page = "https://accounts.google.com/v3/signin/continue?plt=SYNTHETIC";
    const answer = (quota: Record<string, unknown>) => vi.spyOn(sharedHostConnectionRegistry, "requestUsageProbe")
      .mockResolvedValue({ available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: null, ...quota } as never);
    // A reading from before does not keep standing in for the account.
    await usage(`own~${A}`, 1);
    await usage("own", 70);
    answer({ error: "account_verification_required", verification_url: page });
    await refreshHostUsage(db.pool, HOST, "claude_code", `own~${A}`);
    const read = async (config?: ServerConfig) => (await conversationAgentAccounts(db.pool, SPACE, session, OWNER, config))[0]!.accounts[1]!;
    expect(await read(config())).toMatchObject({ account: A, problem: "needs_verification", verification_url: page, windows: [] });
    // Without the right to manage the Host the state is told, the link is not.
    expect(await read()).not.toHaveProperty("verification_url");
    expect((await save({ account_choice: { choice: { mode: "fixed", account: A } } })).json().error.metadata.code).toBe("account_unusable");
    await choose({ mode: "auto", accounts: [A, "default"], ...CLI_ACCOUNT_AUTO_DEFAULTS });
    expect((await threadOf(await send("Go."))).runtime_installation).toBe("own");
    answer({ available: true, session_pct: 3 });
    await refreshHostUsage(db.pool, HOST, "claude_code", `own~${A}`);
    expect(await read(config())).toMatchObject({ problem: null });
  });

  describe("accounts that list different models", () => {
    const catalog = async (target = session) => {
      const response = await app!.inject({ method: "GET", url: `/api/v1/agents/${AGENT}/conversation-backends?session_id=${target}` });
      expect(response.statusCode, response.body).toBe(200);
      const option = response.json().options[0] as ConversationBackendOption;
      const model = option.session_config_options!.find(entry => entry.category === "model") as { options: Array<{ value: string }> };
      return { ...option, listed: model.options.map(choice => choice.value).filter(value => value !== "default") };
    };
    const model = (value: string) => ({ id: "model", type: "select", category: "model", value });
    const saveModel = (value: string, target = session) => app!.inject({ method: "PUT", url: `/api/v1/agents/${AGENT}/conversation-session-config`, headers: { "idempotency-key": randomUUID() },
      payload: { session_id: target, runtime_profile_id: profile, session_config: [model(value)] } });
    const savedConfig = async () => (await db.pool.query("SELECT session_config_json AS config FROM session_conversation_backends WHERE session_id=$1 AND agent_id=$2", [session, AGENT])).rows[0]!.config;
    beforeEach(async () => { if (db.available) await models({ own: ["small"], [`own~${A}`]: ["small", "large"], [`own~${B}`]: ["other"] }); });

    it("lists each model once with the accounts that have it, and nothing extra where the lists agree", async ctx => {
      if (!db.available) return ctx.skip();
      await choose(auto());
      const first = await catalog();
      expect(first.listed).toEqual(["small"]);
      expect(first.account_models).toEqual({ mode: "auto", accounts: [{ account: "default", label: null }, { account: A, label: "YJ" }],
        models: [expect.objectContaining({ value: "small", accounts: ["default", A] }), expect.objectContaining({ value: "large", accounts: [A] })] });
      // An account the person did not tick adds nothing.
      await choose(auto({ accounts: ["default"] }));
      expect((await catalog()).account_models).toBeUndefined();
      await choose(null);
      expect((await catalog()).account_models).toMatchObject({ mode: "agent", accounts: [{ account: "default" }, { account: A }] });
      await models({ own: ["small"], [`own~${A}`]: ["small"] });
      expect((await catalog()).account_models).toBeUndefined();
    });

    it("tells no one else which accounts the Host holds", async ctx => {
      if (!db.available) return ctx.skip();
      __setAuthIdentityForTests({ spaceId: SPACE, userId: MEMBER });
      expect((await catalog()).account_models).toBeUndefined();
    });

    it("runs an automatic turn on the ticked account that has the model, leaving a warm one, and waits there when it is used up", async ctx => {
      if (!db.available) return ctx.skip();
      await usage("own", 0); await usage(`own~${A}`, 80);
      await choose({ mode: "fixed", account: "default" });
      await finish(await send("Look around."), "session-own");
      await choose(auto());
      expect((await saveModel("large")).statusCode).toBe(200);
      const run = await send("Now the hard part.");
      expect((await threadOf(run)).runtime_installation).toBe(`own~${A}`);
      await finish(run, "session-a");
      await usage(`own~${A}`, 100);
      expect((await threadOf(await send("More."))).runtime_installation).toBe(`own~${A}`);
    });

    it("refuses another account's model where the account is fixed or not ticked", async ctx => {
      if (!db.available) return ctx.skip();
      await choose({ mode: "fixed", account: "default" });
      expect((await saveModel("large")).statusCode).toBe(422);
      await choose(auto({ accounts: ["default"] }));
      expect((await saveModel("large")).statusCode).toBe(422);
    });

    it("moves to the confirmed account together with its model, or changes neither", async ctx => {
      if (!db.available) return ctx.skip();
      await choose({ mode: "fixed", account: "default" });
      const before = await savedConfig();
      expect((await save({ account_model: { account: A, model: "missing" } })).statusCode).toBe(422);
      expect(await savedConfig()).toEqual(before);
      expect((await conversationAgentAccounts(db.pool, SPACE, session, OWNER))[0]!.choice).toEqual({ mode: "fixed", account: "default" });
      const moved = await save({ account_model: { account: A, model: "large" } });
      expect(moved.statusCode, moved.body).toBe(200);
      expect(await savedConfig()).toEqual([model("large")]);
      expect((await threadOf(await send("Go on."))).runtime_installation).toBe(`own~${A}`);
    });

    it("gives work that names a model for itself to an account that has it, and keeps the conversation's own setting", async ctx => {
      if (!db.available) return ctx.skip();
      await choose(auto({ strategy: "saver" }));
      expect((await saveModel("small")).statusCode).toBe(200);
      await finish(await send("Look around."), "session-own");
      const resolve = (named?: string) => new PgConversationBackendRepository(db.pool).resolveBinding({ space_id: SPACE, user_id: OWNER, session_id: session, agent_id: AGENT, turn: true, ...(named ? { model: named } : {}) });
      expect((await resolve()).runtime_installation).toBe("own");
      expect((await resolve("LARGE")).runtime_installation).toBe(`own~${A}`);
      expect(await savedConfig()).toEqual([model("small")]);
      // The runtime's own default runs anywhere, so the saved model does not move the work.
      await choose({ mode: "fixed", account: "default" });
      await send("Back here.").then(run => finish(run, "session-own"));
      await choose(auto({ strategy: "saver" }));
      expect((await saveModel("large")).statusCode).toBe(200);
      expect((await resolve("default")).runtime_installation).toBe("own");
    });

    it("leaves an account the person has unticked, though only it has the saved model", async ctx => {
      if (!db.available) return ctx.skip();
      expect((await save({ account_model: { account: A, model: "large" } })).statusCode).toBe(200);
      await finish(await send("Look around."), "session-a");
      await choose(auto({ accounts: ["default"] }));
      expect((await threadOf(await send("Go on."))).runtime_installation).toBe("own");
    });

    it("refuses a model only an unticked account has, though the conversation is still on it", async ctx => {
      if (!db.available) return ctx.skip();
      await choose({ mode: "fixed", account: A });
      await finish(await send("Look around."), "session-a");
      await choose(auto({ accounts: ["default"] }));
      expect((await saveModel("large")).statusCode).toBe(422);
      expect((await saveModel("small")).statusCode).toBe(200);
    });

    it("saves for clones what the newly named account offers, as the menu shows it", async ctx => {
      if (!db.available) return ctx.skip();
      await models({ own: ["small", "tiny"], [`own~${A}`]: ["small", "large"] });
      await finish(await send("Look around."), "session-own");
      await choose({ mode: "fixed", account: A });
      const clones = (value: string) => app!.inject({ method: "PUT", url: `/api/v1/agents/${AGENT}/conversation-session-config`, headers: { "idempotency-key": randomUUID() },
        payload: { session_id: session, clone_config: [model(value)] } });
      expect((await clones("tiny")).statusCode).toBe(422);
      expect((await clones("large")).statusCode).toBe(200);
    });

    it("lists the named account's models at once, before the next message moves there", async ctx => {
      if (!db.available) return ctx.skip();
      await finish(await send("Look around."), "session-own");
      await choose({ mode: "fixed", account: A });
      expect((await catalog()).listed).toEqual(["small", "large"]);
    });
  });

  it("shows what is left on each account before and after the first message", async ctx => {
    if (!db.available) return ctx.skip();
    await usage("own", 80);
    const read = async () => (await conversationAgentAccounts(db.pool, SPACE, session, OWNER))[0]!;
    expect(await read()).toMatchObject({ agent_id: AGENT, choice: null, source: "agent", can_summarize: false, idle_summary: { enabled: false }, accounts: [
      { account: "default", label: null, problem: null, in_use: true, windows: [{ id: "session", group: "account", utilization: 80 }] },
      { account: A, label: "YJ", problem: null, in_use: false, windows: [] },
      { account: B, label: "Old", problem: "signed_out", in_use: false },
    ] });
    await choose({ mode: "fixed", account: A });
    await finish(await send("Go."), "session-yj");
    expect(await read()).toMatchObject({ source: "conversation", can_summarize: true, accounts: [{ in_use: false }, { account: A, in_use: true }, { in_use: false }] });
  });
});

describe("work an exhausted account stopped", () => {
  async function refuse(run: RunRecord) {
    const attempt = await new PgRunRepository(db.pool).getLatestRunAttempt(SPACE, run.id);
    const message = `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 3600}`;
    if (attempt) await db.pool.query("UPDATE run_attempts SET status='failed', error_code=$2, ended_at=now() WHERE id=$1", [attempt.id, SUBSCRIPTION_QUOTA_EXHAUSTED]);
    else await db.pool.query("INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,error_code,started_at,ended_at,created_at,updated_at) VALUES ($1,$2,$3,1,'failed',$4,now(),now(),now(),now())", [randomUUID(), SPACE, run.id, SUBSCRIPTION_QUOTA_EXHAUSTED]);
    await db.pool.query("UPDATE runs SET status='failed', ended_at=now(), error_message=$2, error_json=$3::jsonb WHERE id=$1", [run.id, message, JSON.stringify({ error_code: SUBSCRIPTION_QUOTA_EXHAUSTED })]);
    const failed = (await new PgRunRepository(db.pool).getRun(SPACE, run.id))!;
    await new PgRunSupervisor(db.pool).supervise({ run: failed, attempt_number: attempt?.attempt_number ?? 1, evaluation: { outcome_status: "failed", failure_reason_code: SUBSCRIPTION_QUOTA_EXHAUSTED } });
  }
  const noReading = { read: async () => ({ window: null, checked_at: null }) };
  const marker = async (run: RunRecord) => (await db.pool.query("SELECT output_json->'waiting_for_quota' AS marker FROM runs WHERE id=$1", [run.id])).rows[0]!.marker;

  it("goes on with another ticked account, with the conversation it had joined, and blames the account that refused", async ctx => {
    if (!db.available) return ctx.skip();
    await choose(auto({ strategy: "saver" }));
    await finish(await send("Refactor the parser."), "session-own", { reply: "The tokenizer is split out." });
    const run = await send("Now the tests.");
    expect(resumed(run)).toBe("session-own");
    await refuse(run);
    expect(await marker(run)).toMatchObject({ recovery: { auto_continue: true, settings_account_switch: true } });
    expect(await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 1000) })).toBe(1);
    const moved = (await new PgRunRepository(db.pool).getRun(SPACE, run.id))!;
    expect((await threadOf(moved)).runtime_installation).toBe(`own~${A}`);
    expect(resumed(moved)).toBeNull();
    expect(moved.prompt).toContain("The tokenizer is split out.");
    // The message itself is the turn's own input, delivered beside this prompt.
    expect(moved.prompt).toContain("An earlier attempt at this turn stopped");
    expect((moved.model_override_json as { chat_turn: { assigned_task: string } }).chat_turn.assigned_task).toBe("Now the tests.");
    expect((await threadOf(run)).status).toBe("closed");
    const accounts = (await conversationAgentAccounts(db.pool, SPACE, session, OWNER))[0]!;
    expect(accounts.accounts.find(account => account.in_use)?.account).toBe(A);
    // The refusal stays with the account that gave it: a new conversation avoids it.
    await choose(auto(), true);
    expect((await threadOf(await send("New work.", await conversation()))).runtime_installation).toBe(`own~${A}`);
  });

  it("waits rather than go on with an account that lacks the chosen model", async ctx => {
    if (!db.available) return ctx.skip();
    await models({ own: ["small"], [`own~${A}`]: ["small", "large"] });
    await choose({ mode: "fixed", account: A });
    expect((await save({ account_model: { account: A, model: "large" } })).statusCode).toBe(200);
    await choose(auto());
    const run = await send("The hard part.");
    await refuse(run);
    await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 1000) });
    expect((await threadOf((await new PgRunRepository(db.pool).getRun(SPACE, run.id))!)).runtime_installation).toBe(`own~${A}`);
    // Once the other account has it too and the person confirms their accounts, the same work goes on there.
    await models({ own: ["small", "large"], [`own~${A}`]: ["small", "large"] });
    await choose(auto());
    expect(await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 2000) })).toBe(1);
    expect((await threadOf((await new PgRunRepository(db.pool).getRun(SPACE, run.id))!)).runtime_installation).toBe("own");
  });

  it("goes on when the person changes the accounts of the whole CLI", async ctx => {
    if (!db.available) return ctx.skip();
    await save({ account_choice: { scope: "cli", choice: { mode: "fixed", account: "default" } } });
    const run = await send("Refactor the parser.");
    await refuse(run);
    await save({ account_choice: { scope: "cli", choice: { mode: "fixed", account: A } } });
    expect(await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 1000) })).toBe(1);
    expect((await threadOf((await new PgRunRepository(db.pool).getRun(SPACE, run.id))!)).runtime_installation).toBe(`own~${A}`);
  });

  it("waits on a fixed account until the person names another", async ctx => {
    if (!db.available) return ctx.skip();
    await choose({ mode: "fixed", account: "default" });
    const run = await send("Refactor the parser.");
    await refuse(run);
    expect(await marker(run)).toMatchObject({ recovery: { auto_continue: false } });
    expect(await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 1000) })).toBe(0);
    await choose({ mode: "fixed", account: A });
    expect(await releaseHeldRuns(db.pool, { source: noReading, now: new Date(Date.now() + 1000) })).toBe(1);
    expect((await threadOf((await new PgRunRepository(db.pool).getRun(SPACE, run.id))!)).runtime_installation).toBe(`own~${A}`);
  });
});

describe("summaries Rainver keeps", () => {
  const idle = (now = new Date()) => summarizeIdleConversations(db.pool, runtimeConfig(config()), { now, onError: (_session, error) => { throw error; } });

  it("writes one before the cache expires, only where turned on and long enough, and opens the next cold turn from it", async ctx => {
    if (!db.available) return ctx.skip();
    const first = await send("Refactor the parser.");
    await finish(first, "session-own", { minutesAgo: 56, tokens: 300_000, reply: "The tokenizer is split out." });
    expect(await idle()).toBe(0);
    expect((await save({ idle_summary: { setting: { enabled: true, min_tokens: 400_000 } } })).statusCode).toBe(200);
    expect(await idle()).toBe(0);
    expect((await save({ idle_summary: { setting: { enabled: true, min_tokens: 200_000 } } })).statusCode).toBe(200);
    // Too early, and too late: neither buys anything.
    expect(await idle(new Date(Date.now() - 20 * 60_000))).toBe(0);
    expect(await idle(new Date(Date.now() + 10 * 60_000))).toBe(0);
    const before = (await db.pool.query("SELECT updated_at FROM sessions WHERE id=$1", [session])).rows[0]!.updated_at;
    expect(await idle()).toBe(1);
    expect(await idle()).toBe(0);
    expect((await db.pool.query("SELECT updated_at FROM sessions WHERE id=$1", [session])).rows[0]!.updated_at).toEqual(before);
    const [asked] = await summaryRuns();
    expect(asked!.trigger_origin).toBe("automation");
    const summary = await launch(asked!.id);
    expect(resumed(summary)).toBe("session-own");
    await writeSummary(summary, "Refactor the parser safely.");
    await finish(summary, "session-own", { minutesAgo: 70, tokens: 305_000 });
    const next = await send("Back again.");
    expect(resumed(next)).toBeNull();
    expect(next.prompt).toContain("Refactor the parser safely.");
    expect(next.prompt).not.toContain("The tokenizer is split out.");
  });

  it("keeps the session when the person returns while the cache is warm", async ctx => {
    if (!db.available) return ctx.skip();
    await save({ idle_summary: { setting: { enabled: true, min_tokens: 200_000 } } });
    await finish(await send("Refactor the parser."), "session-own", { minutesAgo: 56, tokens: 300_000 });
    expect(await idle()).toBe(1);
    const summary = await launch((await summaryRuns())[0]!.id);
    await writeSummary(summary, "Refactor the parser safely.");
    await finish(summary, "session-own", { tokens: 305_000 });
    expect(resumed(await send("Back again."))).toBe("session-own");
  });

  it.each([
    ["written", "succeeded", "wrote a summary of this conversation"],
    ["written, with a warning", "degraded", "wrote a summary of this conversation"],
    ["not written", "succeeded", "finished the summary turn without writing a summary"],
    ["failed", "failed", "did not finish the summary of this conversation: The account is signed out."],
    ["stopped", "cancelled", "did not finish the summary of this conversation"],
    ["nobody asked for, failed", "failed", null],
  ])("says in the Room how a summary ended (%s), the only place that does: nothing of it waits to be read", async (what, status, said) => {
    const here = { space: SPACE, session, viewer: OWNER };
    await attentionBaseline(db.pool, OWNER);
    await save({ idle_summary: { setting: { enabled: true, min_tokens: 200_000 } } });
    await finish(await send("Refactor the parser."), "session-own", { minutesAgo: 56, tokens: 300_000, reply: "The tokenizer is split out." });
    expect(await openConversation(db.pool, here)).toBe(1);
    const read = { activity: null, unread: false, for_me: 0, rows: 1, notices: 1 };
    expect(await conversationMarks(db.pool, here)).toEqual(read);
    if (said) await rooms.summarizeAgentContext(identity, room, AGENT, { sessionId: session });
    else expect(await idle()).toBe(1);
    const summary = await launch((await summaryRuns())[0]!.id);
    // The person's own request keeps the Agent busy for them; Rainver's own does not show.
    expect(await conversationMarks(db.pool, here)).toEqual({ ...read, activity: said ? "executing" : null });
    if (what.startsWith("written")) await writeSummary(summary, "Refactor the parser safely.");
    // As settlement leaves it: the Run and its attempt ended.
    await db.pool.query("UPDATE runs SET status=$2::varchar,ended_at=clock_timestamp(),error_json=CASE WHEN $2::varchar='failed' THEN '{\"error_code\":\"runtime_failed\",\"error_text\":\"The account is signed out.\"}'::jsonb END WHERE id=$1", [summary.id, status]);
    await db.pool.query("INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,ended_at,created_at,updated_at) VALUES($1,$2,$3,9,$4,clock_timestamp(),now(),now())", [randomUUID(), SPACE, summary.id, status]);
    const finalizerConfig = runtimeConfig(config());
    const runs = new PgRunRepository(db.pool, finalizerConfig);
    await finalizeChatTurn(finalizerConfig, runs, (await runs.getRun(SPACE, summary.id))!);
    const notices = (await db.pool.query("SELECT content FROM messages WHERE session_id=$1 AND metadata_json->>'host_thread_event'='context_summary'", [session])).rows;
    expect(notices).toEqual(said ? [{ content: `${summary.agent_name} ${said}` }] : []);
    expect(await conversationMarks(db.pool, here)).toEqual(read);
    expect(await openConversation(db.pool, here)).toBe(0);
  });

  it("opens the next turn from the summary at once when the person compacts, on whichever account it runs", async ctx => {
    if (!db.available) return ctx.skip();
    await finish(await send("Refactor the parser."), "session-own", { reply: "The tokenizer is split out." });
    await rooms.summarizeAgentContext(identity, room, AGENT, { sessionId: session, compact: true });
    const summary = await launch((await summaryRuns())[0]!.id);
    await writeSummary(summary, "Refactor the parser safely.");
    await finish(summary, "session-own");
    const next = await send("Now the tests.");
    expect(resumed(next)).toBeNull();
    expect(next.prompt).toContain("Refactor the parser safely.");
    await finish(next, "session-2", { reply: "Tests written." });
    await choose({ mode: "fixed", account: A });
    const moved = await send("Document it.");
    expect(moved.prompt).toContain("Refactor the parser safely.");
    expect(moved.prompt).toContain("Tests written.");
    expect(moved.prompt).not.toContain("The tokenizer is split out.");
  });
});
