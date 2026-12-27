import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { HostCommandFrame, NativeAccountAction, RuntimeInstallation } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { prepareHostConversationDispatch } from "../src/modules/agentGroups/service.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { hostInstallationIds, normalizeHostCapabilities } from "../src/modules/hosts/capabilities.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { hostsModule } from "../src/modules/hosts/index.js";
import { PgHostRepository } from "../src/modules/hosts/repository.js";
import { readSubscriptionUsage } from "../src/modules/hosts/subscriptionUsage.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { conversationSubscriptionLogins, accountLabel } from "../src/modules/rooms/subscriptionLogins.js";
import { buildUnboundRuntimeProfile } from "../src/modules/runs/remoteProviderBinding.js";
import { networkedResumeVerdict, pointerInSharedProfile } from "../src/modules/runs/sensitiveRuntimeProfile.js";
import { hostInstallationAvailability } from "../src/modules/sessions/executionRuntimeAvailability.js";
import { seedAgentWithVersion, seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { hostCommandHarness } from "./support/hostCommandHarness.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

/**
 * Several vendor accounts for one CLI copy (`nativeAccounts.ts`): who may
 * change them, what reaches the Host, and that an Agent's account decides its
 * launch, history and quota everywhere it is named. Every row is synthetic and
 * no Host process or vendor CLI takes part.
 */
const SPACE = randomUUID(), OWNER = randomUUID(), OTHER = randomUUID(), PROJECT = randomUUID();
const HOST = randomUUID(), MACHINE = randomUUID(), SERVER_HOST = randomUUID(), AGENT = randomUUID(), VERSION = randomUUID();
const A = "aaaaaaaaaa", B = "bbbbbbbbbb";
const db = useTestDatabase(import.meta.filename);
let app: FastifyInstance | undefined;
let commands: ReturnType<typeof hostCommandHarness>;

type Copy = Partial<RuntimeInstallation> & { id: string };
const copy = (id: string, over: Partial<RuntimeInstallation> = {}): Copy =>
  ({ id, version: id.startsWith("managed:") ? id.slice(8).split("~")[0]! : "2.1.0", logged_in: true, options: null, health_check_protocol: "acp", ...over });
const account = (base: string, id: string, label: string, over: Partial<RuntimeInstallation> = {}, state: object = {}) =>
  copy(`${base}~${id}`, { native_account: { id, label, disabled: false, ...state }, ...over });
const SUPPORT = { protocol: 1, supported: true, runtimes: ["claude_code", "codex_cli", "acp_cursor", "acp_minimax_code", "acp_antigravity_acp"] };
const capabilities = (installations: Record<string, Copy[]>, over: object = {}) =>
  normalizeHostCapabilities({ installations, host_command_receipts: 1, native_accounts: SUPPORT, ...over }) as unknown as Record<string, unknown>;
const report = (installations: Record<string, Copy[]>, over: object = {}, host = HOST) =>
  new PgHostRepository(db.pool).recordHeartbeat(host, { capabilities_json: capabilities(installations, over), runtime_probes_applied: true } as never);
const url = (runtime: string, installation: string, tail: string, host = HOST) =>
  `/api/v1/hosts/${host}/installations/${runtime}/${encodeURIComponent(installation)}/${tail}`;
/** The daemon side: records each journaled frame and answers it as the journal would. */
function daemon(answer: (frame: Omit<HostCommandFrame, "type" | "request_id">) => Record<string, unknown> = () => ({ type: "tool_result", request_id: "r", ok: true, error: null, installation: "done" })) {
  const sent: Array<Omit<HostCommandFrame, "type" | "request_id">> = [];
  vi.spyOn(sharedHostConnectionRegistry, "requestHostCommand").mockImplementation(async (_host, frame) => {
    sent.push(frame);
    return { sent: true, outcome: "completed", replayed: false, result: answer(frame), error: null };
  });
  return sent;
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["host_command_intents", "jobs", "host_runtime_usage", "run_attempts", "runs", "host_threads", "sessions", "agents", "agent_versions", "projects", "hosts", "machines", "space_memberships", "users", "spaces"], { cascade: true });
  const { now } = await seedSpaceOwnerProject(db.pool, { space: SPACE, owner: OWNER, project: PROJECT, now: new Date().toISOString() });
  await seedSpaceMember(db.pool, { space: SPACE, user: OTHER, role: "member" });
  await seedServerHost(db.pool, { id: SERVER_HOST, now });
  await seedAgentWithVersion(db.pool, { agent: AGENT, version: VERSION, space: SPACE, owner: OWNER, now });
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'laptop','laptop',$3,$3)`, [MACHINE, OWNER, now]);
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, platform, last_heartbeat_at, capabilities_json, created_at, updated_at)
     VALUES ($1,$2,$3,'laptop','remote','linux_native','online','linux',$4,'{}'::jsonb,$4,$4)`, [HOST, OWNER, MACHINE, now]);
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  app = buildModuleServer(config, [hostsModule, agentsModule]);
  commands = hostCommandHarness(db.pool, config);
  __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
  vi.spyOn(sharedHostConnectionRegistry, "isOnline").mockReturnValue(true);
});
afterEach(async () => {
  vi.restoreAllMocks();
  __setAuthIdentityForTests(null);
  await app?.close();
  app = undefined;
});

describe("changing the accounts of a CLI copy", () => {
  it("adds, renames, disables and removes one account through the journaled Host command", async () => {
    await report({ claude_code: [copy("own"), account("own", A, "Work")] });
    const sent = daemon();
    const added = await commands.run(app!, { method: "POST", url: url("claude_code", "own", "accounts"), payload: { label: "Home" } }, HOST);
    expect(added.status).toMatchObject({ status: "succeeded", result: { action: "add" } });
    await commands.run(app!, { method: "PATCH", url: url("claude_code", `own~${A}`, "account"), payload: { label: "Office" } }, HOST);
    await commands.run(app!, { method: "PATCH", url: url("claude_code", `own~${A}`, "account"), payload: { disabled: true } }, HOST);
    await commands.run(app!, { method: "DELETE", url: url("claude_code", `own~${A}`, "account") }, HOST);
    const inner = sent.map((frame) => frame.command as Extract<HostCommandFrame["command"], { type: "native_account" }>);
    expect(inner.every((frame) => frame.type === "native_account" && frame.installation === "own" && frame.runtime_key === "claude_code")).toBe(true);
    const [add, ...rest] = inner.map((frame) => frame.operation) as [Extract<NativeAccountAction, { action: "add" }>, ...NativeAccountAction[]];
    expect(add).toEqual({ action: "add", account_id: expect.stringMatching(/^[a-f0-9]{10}$/), label: "Home" });
    expect(rest).toEqual([
      { action: "update", account_id: A, label: "Office" }, { action: "update", account_id: A, disabled: true }, { action: "remove", account_id: A },
    ]);
  });

  it("shows the Host's refusal when a Run still uses the account", async () => {
    await report({ codex_cli: [copy("own"), account("own", A, "Work")] });
    daemon(() => ({ type: "tool_result", request_id: "r", ok: false, error: "A Run is using this account.", installation: null }));
    const { status } = await commands.run(app!, { method: "DELETE", url: url("codex_cli", `own~${A}`, "account") }, HOST);
    expect(status).toMatchObject({ status: "failed", error: { detail: "A Run is using this account." } });
  });

  it("refuses what the Host cannot keep apart, and anything that is not an account", async () => {
    const installations = { claude_code: [copy("own"), account("own", A, "Work"), copy("managed:1.0.0")], opencode: [copy("own")], acp_antigravity_acp: [copy("own")], acp_goose: [copy("own")] };
    await report(installations);
    const refused = async (method: "POST" | "PATCH" | "DELETE", target: string, payload?: object) => {
      const response = await commands.submit(app!, { method, url: target, ...(payload ? { payload } : {}) });
      return [response.statusCode, response.body] as const;
    };
    const cases: Array<[number, string, Awaited<ReturnType<typeof refused>>]> = [
      [422, "sessions together", await refused("POST", url("opencode", "own", "accounts"), { label: "x" })],
      [422, "not verified", await refused("POST", url("acp_goose", "own", "accounts"), { label: "x" })],
      [422, "not to another account", await refused("POST", url("claude_code", `own~${A}`, "accounts"), { label: "x" })],
      [422, "does not report", await refused("POST", url("claude_code", "managed:9.9.9", "accounts"), { label: "x" })],
      [409, "already has this name", await refused("POST", url("claude_code", "own", "accounts"), { label: "work" })],
      [422, "own login", await refused("DELETE", url("claude_code", "own", "account"))],
      [422, "Nothing to change", await refused("PATCH", url("claude_code", `own~${A}`, "account"), {})],
      // The managed copy's removal must not be aimed at an account id.
      [422, "Remove the account", await refused("DELETE", `/api/v1/hosts/${HOST}/installations/claude_code/${encodeURIComponent(`managed:1.0.0~${A}`)}`)],
    ];
    for (const [status, text, [seen, body]] of cases) { expect(seen, body).toBe(status); expect(body).toContain(text); }
    // The same name is free on another copy.
    expect((await commands.submit(app!, { method: "POST", url: url("claude_code", "managed:1.0.0", "accounts"), payload: { label: "Work" } })).statusCode).toBe(202);
    await report(installations, { native_accounts: undefined });
    const old = await refused("POST", url("claude_code", "own", "accounts"), { label: "x" });
    expect(old[0]).toBe(409); expect(old[1]).toContain("host_update_required");
    await report(installations, { native_accounts: { ...SUPPORT, supported: false } });
    expect((await refused("POST", url("claude_code", "own", "accounts"), { label: "x" }))[1]).toContain("platform_unsupported");
  });

  it("follows what each Host says about Antigravity, and still lets an account go once it cannot be kept apart", async () => {
    const installations = { acp_antigravity_acp: [copy("own"), account("own", A, "Work")] };
    const add = () => commands.submit(app!, { method: "POST", url: url("acp_antigravity_acp", "own", "accounts"), payload: { label: "x" } });
    // A daemon from before Antigravity accounts lists the other CLIs only.
    await report(installations, { native_accounts: { ...SUPPORT, runtimes: ["claude_code", "codex_cli"] } });
    const old = await add();
    expect([old.statusCode, old.body]).toEqual([409, expect.stringContaining("host_update_required")]);
    await report(installations, { native_accounts: { ...SUPPORT, runtimes: ["claude_code"], not_isolated: ["acp_antigravity_acp"] } });
    const shared = await add();
    expect([shared.statusCode, shared.body]).toEqual([422, expect.stringContaining("login_not_isolated")]);
    const sent = daemon(), target = url("acp_antigravity_acp", `own~${A}`, "account");
    for (const request of [{ method: "PATCH" as const, payload: { disabled: true } }, { method: "DELETE" as const }]) {
      expect((await commands.run(app!, { ...request, url: target }, HOST)).status).toMatchObject({ status: "succeeded" });
    }
    expect(sent).toHaveLength(2);
    await report(installations);
    expect((await commands.run(app!, { method: "POST", url: url("acp_antigravity_acp", "own", "accounts"), payload: { label: "x" } }, HOST)).status).toMatchObject({ status: "succeeded" });
  });

  it("is the paired Host's owner's alone; the built-in Host's needs the instance administrator", async () => {
    await report({ claude_code: [copy("own"), account("own", A, "Work")] });
    await report({ claude_code: [copy("own"), account("own", A, "Shared")] }, {}, SERVER_HOST);
    const statuses = async () => Promise.all([
      commands.submit(app!, { method: "POST", url: url("claude_code", "own", "accounts"), payload: { label: "x" } }),
      commands.submit(app!, { method: "PATCH", url: url("claude_code", `own~${A}`, "account"), payload: { disabled: true } }),
      commands.submit(app!, { method: "DELETE", url: url("claude_code", `own~${A}`, "account") }),
    ]).then((all) => all.map((response) => response.statusCode));
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OTHER });
    expect(await statuses()).toEqual([404, 404, 404]);
    expect((await commands.submit(app!, { method: "POST", url: url("claude_code", "own", "accounts", SERVER_HOST), payload: { label: "x" } })).statusCode).toBe(404);
    expect((await db.pool.query("SELECT 1 FROM host_command_intents")).rowCount).toBe(0);
  });
});

describe("an Agent's selected account", () => {
  const profileOf = async () => (await db.pool.query<{ id: string; runtime_installation: string }>("SELECT id, runtime_installation FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default", [AGENT])).rows[0]!;
  const select = async (installation: string) => commands.submit(app!, { method: "PATCH", url: `/api/v1/agents/${AGENT}/runtime-profiles/${(await profileOf()).id}`,
    payload: { runtime_key: "claude_code", execution_host_id: HOST, workspace_mode: "managed", runtime_installation: installation } });
  const backend = (installation: string) => ({ execution_host_id: HOST, workspace_mode: "managed", workspace_location_id: null, runtime_key: "claude_code", runtime_installation: installation }) as never;

  it("is chosen among what the Host reports and refused when it is not there", async () => {
    await report({ claude_code: [copy("own"), account("own", A, "Work")] });
    const chosen = await select(`own~${A}`);
    expect(chosen.statusCode, chosen.body).toBe(200);
    expect((await profileOf()).runtime_installation).toBe(`own~${A}`);
    expect((await select(`own~${B}`)).statusCode).toBeGreaterThanOrEqual(400);
    expect((await profileOf()).runtime_installation).toBe(`own~${A}`);
  });

  it("follows its managed copy through an upgrade and rollback without ever becoming the copy's own login", async () => {
    const versions = (version: string) => ({ claude_code: [copy(`managed:${version}`), account(`managed:${version}`, A, "Work"), account(`managed:${version}`, B, "Home")] });
    await report(versions("1.0.0"));
    expect((await select(`managed:1.0.0~${A}`)).statusCode).toBe(200);
    const threads = new PgHostThreadRepository(db.pool);
    const thread = (user: string, installation: string) => threads.getOrCreateForDirect({ workspaceMode: "managed", executionHostId: HOST, userId: user, agentId: AGENT, runtimeKey: "claude_code", runtimeInstallation: installation, createdByUserId: user });
    const named = await thread(OWNER, `managed:1.0.0~${A}`), plain = await thread(OTHER, "managed:1.0.0");
    for (const version of ["2.0.0", "1.0.0"]) {
      await report(versions(version));
      expect((await profileOf()).runtime_installation).toBe(`managed:${version}~${A}`);
      expect((await threads.getById(named.id))!.runtime_installation).toBe(`managed:${version}~${A}`);
      expect((await threads.getById(plain.id))!.runtime_installation).toBe(`managed:${version}`);
    }
    // Removing the account from the Host leaves the Agent on it, unusable, rather than on another login.
    await report({ claude_code: [copy("managed:1.0.0"), account("managed:1.0.0", B, "Home")] });
    expect((await profileOf()).runtime_installation).toBe(`managed:1.0.0~${A}`);
    await expect(prepareHostConversationDispatch({ db: db.pool, backend: backend(`managed:1.0.0~${A}`), container: { kind: "direct", user_id: OWNER }, sessionId: randomUUID(), spaceId: SPACE, projectId: null, agentId: AGENT, userId: OWNER }))
      .rejects.toThrow(/runtime is unavailable/);
  });

  it("is unusable when disabled, signed out or signed in as somebody else, whatever the copy's own login is", async () => {
    const usable = (over: Partial<RuntimeInstallation>, state: object = {}, mode?: "model_provider") => hostInstallationAvailability(
      { capabilities_json: capabilities({ claude_code: [copy("own"), account("own", A, "Work", over, state)] }) } as never, "claude_code", `own~${A}`, mode).usable;
    expect(usable({})).toBe(true);
    expect(usable({ logged_in: false })).toBe(false);
    expect(usable({}, { disabled: true })).toBe(false);
    expect(usable({}, { identity_mismatch: true })).toBe(false);
    expect(usable({}, { identity_unconfirmed: true })).toBe(false);
    // An ACP session that opens without a sign-in is not this account's.
    expect(usable({ logged_in: false, options: { config_options: [], session_available: true } })).toBe(false);
    // A Provider pays for this one; the account is not used.
    expect(usable({ logged_in: false }, { disabled: true }, "model_provider")).toBe(true);
    // An account whose report cannot be read is not reported, instead of passing for the copy.
    expect(hostInstallationIds({ installations: { claude_code: [copy("own"), { ...copy(`own~${A}`) }, account("own", B, "Home", { id: `own~${A}` })] } }, "claude_code")).toEqual(["own"]);
  });

  it("keeps each account's CLI directory, and never resumes a session in another's", async () => {
    const scope = { agent_id: AGENT, container_kind: "direct" as const, container_id: OWNER };
    const key = (installation: string) => buildUnboundRuntimeProfile("claude_code", scope, installation).profile_key;
    expect([key("own"), key(`own~${A}`), key(`managed:1.0.0~${B}`)].map((value) => value.split("/").at(-1))).toEqual(["ambient", `ambient.${A}`, `ambient.${B}`]);
    // The directory belongs to the account, not to a version of the program.
    expect(key(`managed:1.0.0~${B}`)).toBe(key(`managed:2.0.0~${B}`));

    await report({ claude_code: [copy("own"), account("own", A, "Work"), account("own", B, "Home")] });
    const session = randomUUID();
    await db.pool.query("INSERT INTO sessions (id, space_id, user_id, status, created_at, updated_at) VALUES ($1,$2,$3,'active',now(),now())", [session, SPACE, OWNER]);
    const admit = (installation: string) => prepareHostConversationDispatch({ db: db.pool, backend: backend(installation), container: { kind: "direct", user_id: OWNER }, sessionId: session, spaceId: SPACE, projectId: null, agentId: AGENT, userId: OWNER });
    const threads = new PgHostThreadRepository(db.pool);
    const run = async (threadId: string, installation: string, vendor: string) => {
      const id = randomUUID(), launch = randomUUID();
      await seedRun(db.pool, { id, space: SPACE, owner: OWNER, agent: AGENT, version: VERSION, existingAgent: true });
      await db.pool.query("UPDATE runs SET session_id=$2, host_task_thread_id=$3 WHERE id=$1", [id, session, threadId]);
      await db.pool.query(`INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, launch_isolation_json, created_at, updated_at) VALUES ($1,$2,$3,1,'succeeded',$4,$5::jsonb,now(),now())`,
        [randomUUID(), SPACE, id, launch, JSON.stringify({ launch_id: launch, host_id: HOST, host_kind: "remote", egress_profile: "default", sandbox_mode: "read_write", profile_key: key(installation) })]);
      await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL, last_session_id=$2 WHERE id=$1", [threadId, session]);
      await threads.recordRunOutcome(threadId, { lastRunId: id, vendorSessionId: vendor, sessionReset: false });
      return id;
    };
    const first = (await admit(`own~${A}`))!.host_thread;
    const runId = await run(first.id, `own~${A}`, "vendor-a");
    expect(await pointerInSharedProfile(db.pool, first.id, "vendor-a")).toBe(false);
    const verdict = (installation: string) => networkedResumeVerdict(db.pool, { threadId: first.id, runId, vendorSessionId: "vendor-a", profileKey: key(installation) });
    expect([await verdict(`own~${A}`), await verdict(`own~${B}`), await verdict("own")]).toEqual(["resumable", "unconfirmed", "unconfirmed"]);
    // The next turn of the same account continues; a Run still in flight keeps the switch waiting.
    const again = (await admit(`own~${A}`))!.host_thread;
    expect(again).toMatchObject({ id: first.id, vendor_session_id: "vendor-a" });
    await expect(admit(`own~${B}`)).rejects.toThrow(/previous CLI account/);
    await db.pool.query("UPDATE host_threads SET dispatch_lock_id=NULL WHERE id=$1", [first.id]);
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [runId]);
    await expect(admit(`own~${B}`)).rejects.toThrow(/previous CLI account/);
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [runId]);
    const switched = (await admit(`own~${B}`))!.host_thread;
    expect(switched.id).not.toBe(first.id);
    expect(switched).toMatchObject({ runtime_installation: `own~${B}`, vendor_session_id: null });
    expect(await threads.getById(first.id)).toMatchObject({ status: "closed", vendor_session_id: "vendor-a" });
  });

  it("owns its quota: two accounts of one copy are two pools, named by their owner", async () => {
    await report({ claude_code: [copy("own"), account("own", A, "Work"), account("own", B, "Home")] });
    const quota = (used: number, who: string) => JSON.stringify({ available: true, session_pct: used, session_resets: null, week_pct: null, week_resets: null, error: null,
      account: { provider: "anthropic", product: "claude", account_id: who.repeat(64), organization_id: "f".repeat(64) } });
    for (const [installation, used, who] of [["own", 10, "1"], [`own~${A}`, 20, "2"], [`own~${B}`, 30, "3"]] as const) {
      await db.pool.query("INSERT INTO host_runtime_usage (host_id, runtime_key, installation, quota_json, checked_at) VALUES ($1,'claude_code',$2,$3::jsonb,now())", [HOST, installation, quota(used, who)]);
    }
    const pools = (await readSubscriptionUsage(db.pool, OWNER, false)).items;
    expect(pools.map((pool) => [pool.connections[0]!.installation, pool.connections[0]!.account_label, pool.windows[0]?.used_pct]).sort()).toEqual([
      ["own", undefined, 10], [`own~${A}`, "Work", 20], [`own~${B}`, "Home", 30],
    ]);
    const session = randomUUID();
    await db.pool.query("INSERT INTO sessions (id, space_id, user_id, status, created_at, updated_at) VALUES ($1,$2,$3,'active',now(),now())", [session, SPACE, OWNER]);
    await new PgHostThreadRepository(db.pool).getOrCreateForConversationAgent({ executionHostId: HOST, workspaceMode: "managed", workspaceLocationId: null, spaceId: SPACE, sessionId: session, agentId: AGENT, runtimeKey: "claude_code", runtimeInstallation: `own~${A}`, createdByUserId: OWNER });
    const logins = await conversationSubscriptionLogins(db.pool, SPACE, session);
    expect(logins.map((login) => [login.installation, accountLabel(login)])).toEqual([[`own~${A}`, "Claude Code · laptop (Work)"]]);
  });
});
