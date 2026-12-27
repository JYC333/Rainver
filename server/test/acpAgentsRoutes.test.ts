import { ownCliReleases } from "../src/modules/hosts/ownCliReleases.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOGIN_INPUT_MAX_CHARS } from "@rainver/protocol";
import type { FastifyInstance } from "fastify";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { hostCommandHarness, seedHostCommandSpace } from "./support/hostCommandHarness.js";
import { wakeHostCommandsForHost } from "../src/modules/hosts/hostCommandWorker.js";
import { keyed, refused, succeeded } from "./support/systemCommandHarness.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { hostsModule } from "../src/modules/hosts/index.js";
import { acpAgentsModule } from "../src/modules/acpAgents/index.js";
import { startAcpAgentSpecRefresh } from "../src/modules/acpAgents/specRefresh.js";
import { __setAcpRegistryForTests, type AcpRegistryEntry } from "../src/modules/acpAgents/registry.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests, __setAuthRepositoryForTests, type AuthRepository, type CurrentUser } from "../src/modules/auth/identity.js";
import { getRuntimeAdapterSpec, listRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/specs.js";
import { AcpAgentService, acpAgentRuntimeAdapterSpec } from "../src/modules/acpAgents/service.js";
import { acpRuntimeProbe } from "../src/modules/hosts/runtimeProbes.js";
import { MIN_HOST_DAEMON_VERSION } from "../src/modules/hosts/daemonCompatibility.js";
import { getDbPool } from "../src/db/pool.js";
import { setDynamicRuntimeAdapterSpecs } from "../src/modules/runtimeAdapters/dynamicSpecs.js";

/** A daemon's whole hello, as `helloInfo()` sends it; the wire requires all of it. */
const HELLO_INFO = {
  platform: "linux",
  arch: "x64",
  daemon_version: MIN_HOST_DAEMON_VERSION,
  environment_kind: "linux_native",
  capabilities_json: {},
  workspace_reports: [],
  managed_workspaces: [],
  ambient_sessions: [],
};

// Real-Postgres coverage for enabling an ACP-registry agent and installing a
// managed copy of it on a paired host. The registry itself is stubbed (no
// network in tests); the daemon is a real WebSocket client answering the
// `install_tool` frame.

const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SPACE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const ADMIN_TOKEN = "admin-session";
const MEMBER_TOKEN = "member-session";

const GOOSE: AcpRegistryEntry = {
  id: "goose",
  name: "goose",
  version: "1.2.3",
  description: "An agent",
  repository: null,
  license: "Apache-2.0",
  icon: null,
  distribution: { kind: "npx", package: "goose-acp@1.2.3", args: [], env: {} },
};

let app: FastifyInstance | undefined;
const db = useTestDatabase(import.meta.filename);

function user(id: string, email: string): CurrentUser {
  return { id, email, display_name: id, avatar_url: null, is_instance_admin: false, created_at: new Date().toISOString(), default_space_id: null, last_login_at: null };
}

function stubAuth(): AuthRepository {
  const users: Record<string, CurrentUser> = { [ADMIN_TOKEN]: user(ADMIN, "admin@example.test"), [MEMBER_TOKEN]: user(MEMBER, "member@example.test") };
  return {
    async getCurrentUser(sessionToken?: string) {
      const found = sessionToken ? users[sessionToken] : undefined;
      return found ?? { statusCode: 401, detail: "Not authenticated" };
    },
  } as unknown as AuthRepository;
}

function asUser(userId: string) {
  __setAuthIdentityForTests({ userId, spaceId: SPACE, sessionToken: userId === ADMIN ? ADMIN_TOKEN : MEMBER_TOKEN } as never);
}

let commands: ReturnType<typeof hostCommandHarness>;

function httpBaseUrl(): string {
  const address = app!.server.address();
  if (!address || typeof address === "string") throw new Error("not listening on TCP");
  return `http://127.0.0.1:${address.port}`;
}

function hostSocket(token: string): WebSocket {
  const url = `${httpBaseUrl().replace(/^http/, "ws")}/internal/hosts/ws`;
  return new (WebSocket as unknown as {
    new (url: string, init: { headers: Record<string, string> }): WebSocket;
  })(url, { headers: { Authorization: `Bearer ${token}` } });
}

beforeAll(async () => {
  if (!db.available) return;
  app = buildModuleServer(
    loadConfig({ SERVER_DATABASE_URL: db.connectionUri, INSTANCE_ADMIN_EMAIL: "admin@example.test" }),
    [hostsModule, acpAgentsModule],
  );
  commands = hostCommandHarness(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri, INSTANCE_ADMIN_EMAIL: "admin@example.test" }));
  await app.listen({ port: 0, host: "127.0.0.1" });
});

beforeEach(async () => {
  vi.spyOn(ownCliReleases, "peek").mockReturnValue(null);
  if (!db.available) return;
  await resetTables(db.pool, ["host_command_intents", "jobs", "hosts", "settings", "operation_idempotency", "policy_decision_records", "space_memberships", "spaces", "users"], { cascade: true });
  const now = new Date().toISOString();
  for (const [id, email] of [[ADMIN, "admin@example.test"], [MEMBER, "member@example.test"]]) {
    await db.pool.query(
      `INSERT INTO users (id, email, display_name, status, created_at, updated_at, registration_source) VALUES ($1, $2, $1, 'active', $3, $3, 'system')`,
      [id, email, now],
    );
  }
  await seedHostCommandSpace(db.pool, SPACE, [{ user: ADMIN }, { user: MEMBER }]);
  __setAcpRegistryForTests([GOOSE]);
  __setAuthRepositoryForTests(stubAuth());
  setDynamicRuntimeAdapterSpecs([]);
});

afterEach(() => {
  vi.restoreAllMocks();
  __setAuthIdentityForTests(null);
  __setAuthRepositoryForTests(null);
  __setAcpRegistryForTests(null);
  setDynamicRuntimeAdapterSpecs([]);
});

afterAll(async () => {
  await app?.close();
});

describe("ACP registry agents", () => {
  it("discovers enabled ACP releases without rewriting approval snapshots or installed copies, and preserves them offline", async ctx => {
    if (!db.available || !app) return ctx.skip();
    const service = new AcpAgentService(db.pool);
    await service.enableIn(GOOSE.id, ADMIN);
    const next = {...GOOSE, version:"2.0.0", distribution:{kind:"npx" as const,package:"goose-acp@2.0.0",args:[],env:{}}};
    __setAcpRegistryForTests([next]);
    await service.refreshRuntimeAdapterSpecs();
    expect(acpRuntimeProbe("acp_goose")).toMatchObject({version:next.version,distribution:next.distribution});
    expect((await service.listEnabled())[0].version).toBe(GOOSE.version);
    __setAcpRegistryForTests("unavailable");
    await service.refreshRuntimeAdapterSpecs();
    expect(acpRuntimeProbe("acp_goose")).toMatchObject({version:next.version,distribution:next.distribution});
  });
  it("names every enabled agent to a Host from the first moment the server listens, with the registry out of reach", async ctx => {
    if (!db.available || !app) return ctx.skip();
    await new AcpAgentService(db.pool).enableIn(GOOSE.id, ADMIN);
    // A restarted process: nothing in memory. A Host answered without this agent would report its copies gone.
    setDynamicRuntimeAdapterSpecs([]);
    __setAcpRegistryForTests("unavailable");
    expect(acpRuntimeProbe("acp_goose")).toBeNull();
    // The background registry read answers whenever it can; nothing here may wait for it.
    vi.spyOn(AcpAgentService.prototype, "refreshRuntimeAdapterSpecs").mockResolvedValue(0);
    const error = vi.fn();
    const refresh = await startAcpAgentSpecRefresh(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), { error });
    try {
      expect(acpRuntimeProbe("acp_goose")).toMatchObject({ distribution: GOOSE.distribution, own_candidates: [{ kind: "npm", package: "goose-acp" }] });
      expect(error).not.toHaveBeenCalled();
    } finally { refresh?.stop(); }
  });
  it("resolves the builtins' registry entries in the refresh loop and keeps them off the hello path, network or not", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    const OPENCODE: AcpRegistryEntry = {
      ...GOOSE, id: "opencode", name: "OpenCode", version: "1.18.23",
      distribution: { kind: "binary", platforms: { "linux-x86_64": { archive: "https://x/opencode.tar.gz", cmd: "./opencode", args: ["acp"], sha256: null, env: {} } } },
    };
    const service = new AcpAgentService(getDbPool(db.connectionUri));
    // Nothing resolved yet: the daemon is told there is no distribution.
    __setAcpRegistryForTests("unavailable");
    expect(acpRuntimeProbe("opencode")?.distribution).toBeNull();

    // The refresh loop fetches and persists; hello reads memory.
    __setAcpRegistryForTests([GOOSE, OPENCODE]);
    await service.refreshRegistryCache();
    expect(acpRuntimeProbe("opencode")).toMatchObject({ distribution: OPENCODE.distribution, version: "1.18.23" });

    // A restart with no network: the persisted answer stands.
    __setAcpRegistryForTests("unavailable");
    await service.refreshRegistryCache();
    expect(acpRuntimeProbe("opencode")).toMatchObject({ distribution: OPENCODE.distribution, version: "1.18.23" });

    // Both Host kinds resolve the same registry distribution for explicit upgrades.
    expect(acpRuntimeProbe("opencode", "server")).toMatchObject({
      distribution: OPENCODE.distribution,
      version: OPENCODE.version,
    });
  });

  it("lets only the instance admin enable a registry agent, which then exists as a remote-only runtime adapter", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    asUser(MEMBER);
    // `acp_agent.enable` answers a member the hidden 404 and writes nothing.
    const denied = await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/goose" });
    expect(denied.statusCode).toBe(404);
    expect((await db.pool.query(`SELECT 1 FROM settings WHERE settings_key LIKE 'acp%'`)).rowCount).toBe(0);

    asUser(ADMIN);
    const missing = await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/not-there" });
    expect(missing.statusCode).toBe(404);

    const enabled = await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/goose" }, "enable-goose");
    expect(succeeded(enabled, 201)).toMatchObject({ id: "goose", runtime_key: "acp_goose" });
    // The same key replays the recorded answer instead of re-snapshotting the registry.
    expect(succeeded(await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/goose" }, "enable-goose"), 201)).toEqual(succeeded(enabled, 201));

    // The adapter catalog includes it, shaped as low trust and remote-only.
    const spec = getRuntimeAdapterSpec("acp_goose");
    expect(spec).toMatchObject({
      display_name: "goose",
      runtime_kind: "local_cli",
      baseline_trust_level: "low",
      executable: { command: "acp_goose" },
      distribution: { registry_id: GOOSE.id },
      invocation: { protocol: "acp", remote_host_only: true },
      credentials: { credential_mode: "cli_profile" },
    });
    expect(listRuntimeAdapterSpecs().map((candidate) => candidate.runtime_key)).toContain("acp_goose");

    // The hosts module exposes it for installation, but does not offer it for
    // dispatch until the registry can describe an Agent-isolated login/state
    // root contract.
    const adapters = await app.inject({ method: "GET", url: "/api/v1/hosts/runtime-definitions", headers: { cookie: `better-auth.session_token=${ADMIN_TOKEN}` } });
    expect(adapters.json().items).toContainEqual(expect.objectContaining({
      runtime_key: "acp_goose", capability_probe: "acp_goose", remote_eligible: false,
      latest_managed_version: "1.2.3",
    }));

    const listed = await app.inject({ method: "GET", url: "/api/v1/acp-agents" });
    expect(listed.json().items).toEqual([expect.objectContaining({ id: "goose", installed_on: [] })]);

    // Still installed somewhere: refused, naming the host, until removed there.
    const issued = await app.inject({ method: "POST", url: "/api/v1/hosts/pairing-codes", headers: { cookie: `better-auth.session_token=${ADMIN_TOKEN}` }, payload: { name: "Desk" } });
    const { host_id: deskId, pairing_code: deskCode } = issued.json();
    await app.inject({ method: "POST", url: "/api/v1/hosts/register", payload: { pairing_code: deskCode, ...HELLO_INFO, platform: "linux", arch: "x64" } });
    await db.pool.query(
      `UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`,
      [deskId, JSON.stringify({ installations: { acp_goose: [{ id: "managed:1.2.3", version: "1.2.3", logged_in: false }], acp_second_agent: { legacy: true } } })],
    );
    const obsoleteHostDefault = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${deskId}/default-adapter`,
      payload: { runtime_key: "acp_goose" },
    });
    expect(obsoleteHostDefault.statusCode).toBe(404);
    const stillInstalled = await keyed(app, { method: "DELETE", url: "/api/v1/acp-agents/goose" });
    expect(refused(stillInstalled, 409)).toBe("operation_conflict");
    expect(stillInstalled.json().error).toMatchObject({ message: expect.stringMatching(/Desk/), metadata: { code: "acp_agent_installed" } });
    const other = { ...GOOSE, id: "second-agent", name: "Second agent" };
    __setAcpRegistryForTests([GOOSE, other]);
    succeeded(await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/second-agent" }, "enable-second-agent"), 201);
    expect((await app.inject({ method: "GET", url: "/api/v1/acp-agents" })).json().items).toEqual([
      expect.objectContaining({ id: "goose", installed_on: [{ host_id: deskId, name: "Desk" }] }),
      expect.objectContaining({ id: "second-agent", installed_on: [] }),
    ]);
    expect(succeeded(await keyed(app, { method: "DELETE", url: "/api/v1/acp-agents/second-agent" }, "disable-second-agent")))
      .toMatchObject({ registry_id: "second-agent", disabled: true });
    await db.pool.query(`UPDATE hosts SET capabilities_json = '{}'::jsonb WHERE id = $1`, [deskId]);

    const disabled = await keyed(app, { method: "DELETE", url: "/api/v1/acp-agents/goose" });
    expect(succeeded(disabled)).toMatchObject({ registry_id: "goose", disabled: true });
    expect(getRuntimeAdapterSpec("acp_goose")).toBeNull();
  });

  it("installs an enabled agent on an owned, connected host, logs it in through the daemon's terminal, and refuses a ModelProvider binding for it", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    asUser(ADMIN);
    succeeded(await keyed(app, { method: "PUT", url: "/api/v1/acp-agents/goose" }), 201);

    const issue = await app.inject({ method: "POST", url: "/api/v1/hosts/pairing-codes", headers: { cookie: `better-auth.session_token=${ADMIN_TOKEN}` }, payload: { name: "Box" } });
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    const register = await app.inject({ method: "POST", url: "/api/v1/hosts/register", payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" } });
    const { token } = register.json();

    // Offline: the install is admitted and waits for its Host; nothing reads as installed.
    const install = `/api/v1/hosts/${hostId}/installations/acp_goose`;
    const offline = await commands.submit(app, { method: "POST", url: install });
    expect(offline.statusCode, offline.body).toBe(202);
    const offlineId = offline.json().data.id as string;
    await commands.process();
    expect((await commands.status(app, hostId, offlineId)).json()).toMatchObject({ status: "pending", result: null });
    const stale = await commands.submit(app, { method: "POST", url: install, payload: { expected_version: "0.0.1" } });
    expect(stale.statusCode).toBe(409);

    const socket = hostSocket(token);
    const installFrames: Array<Record<string, unknown>> = [];
    let resolveInstallFrame: (frame: Record<string, unknown>) => void = () => {};
    const installFrame = new Promise<Record<string, unknown>>((resolve) => { resolveInstallFrame = resolve; });
    const helloAck = new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, platform: "linux", arch: "x64" })));
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (frame.type === "hello_ack") resolve(frame);
        if (frame.type === "install_tool") {
          installFrames.push(frame);
          resolveInstallFrame(frame);
          socket.send(JSON.stringify({ type: "tool_result", request_id: frame.request_id, ok: true, error: null, installation: `managed:${frame.version}` }));
        }
      });
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for hello_ack")), 5000);
    });
    // The probe list names the agent, so a daemon that has it reports it.
    const probes = (await helloAck).runtime_probes as Array<Record<string, unknown>>;
    expect(probes).toContainEqual({
      runtime_key: "acp_goose", runtime: null, argv: ["acp_goose"], distribution: GOOSE.distribution,
      version: "1.2.3", login: null, state: null, remote_host_only: true,
      // Where an owner-installed copy might be, for the daemon to verify by handshake.
      own_candidates: [{ kind: "npm", package: "goose-acp", args: [] }],
    });

    // Connected: the waiting command is the one sent, with the parameters it froze when admitted.
    await wakeHostCommandsForHost(db.pool, hostId);
    await commands.process();
    expect((await commands.status(app, hostId, offlineId)).json()).toMatchObject({ status: "succeeded", result: { ok: true, installation: "managed:1.2.3", host_id: hostId, runtime_key: "acp_goose" } });
    expect(await installFrame).toMatchObject({ runtime_key: "acp_goose", version: "1.2.3", distribution: GOOSE.distribution, login: null });
    expect(installFrames).toHaveLength(1);
    const next = {...GOOSE,version:"2.0.0",distribution:{kind:"npx" as const,package:"goose-acp@2.0.0",args:[],env:{}}};
    __setAcpRegistryForTests([next]);
    const upgraded = await commands.run(app,{method:"POST",url:install,payload:{expected_version:next.version}},hostId);
    expect(upgraded.status).toMatchObject({status:"succeeded",result:{ok:true,installation:"managed:2.0.0"}});
    expect(installFrames.at(-1)).toMatchObject({version:next.version,distribution:next.distribution});
    expect((await new AcpAgentService(db.pool).listEnabled())[0].version).toBe(GOOSE.version);
    await db.pool.query(
      `UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`,
      [hostId, JSON.stringify({ runtimes: [], versions: {}, installations: { acp_goose: [{
        id: "managed:1.2.3", version: "1.2.3", logged_in: false,
        options: { config_options: [], session_available: false, auth_methods: [{
          id: "device", name: "Device login", description: null, type: "terminal", args: ["login"], env: {},
        }] },
      }] } })],
    );

    // Removing a managed copy is the same conversation the other way; `own`
    // is not something the daemon can remove.
    const notManaged = await commands.submit(app, { method: "DELETE", url: `/api/v1/hosts/${hostId}/installations/acp_goose/own` });
    expect(notManaged.statusCode).toBe(422);

    // Not the owner: the host does not exist as far as this user can tell.
    asUser(MEMBER);
    const notOwner = await commands.submit(app, { method: "POST", url: install });
    expect(notOwner.statusCode).toBe(404);

    // The login terminal: the daemon runs the copy's login on a PTY and the
    // stream relays it; typed input goes back over the same session.
    asUser(ADMIN);
    const methodRequired = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream`,
      // The login terminal is a stream the web client opens with its own
      // `fetch`; the route refuses a cross-site GET, so the test sends what a
      // browser does.
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(methodRequired.statusCode).toBe(422);
    expect(methodRequired.json().detail).toMatch(/auth_method_id is required/);
    // The same GET starts a vendor login on the owner's machine, and
    // `SameSite=Lax` sends the session cookie on a top-level cross-site GET.
    // So it refuses a request another site caused, and one carrying no fetch
    // metadata and nothing first-party at all.
    for (const headers of [{ "sec-fetch-site": "cross-site" }, {}]) {
      const refused = await app.inject({
        method: "GET",
        url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream?auth_method_id=device`,
        headers,
      });
      expect(refused.statusCode).toBe(403);
      expect(refused.json().detail).toMatch(/Cross-site request refused/);
    }
    // Logout is the spec's command or the CLI-login entry's `logout`; this
    // registry copy has neither, so it fails closed instead of guessing.
    const noLogout = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream?login_action=logout`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(noLogout.statusCode).toBe(422);
    expect(noLogout.json().detail).toMatch(/logout command/);
    // Where the Host reports that it can run the copy's own logout, the action goes to it as such.
    const { capabilities_json: before } = (await db.pool.query(`SELECT capabilities_json FROM hosts WHERE id = $1`, [hostId])).rows[0];
    const able = structuredClone(before);
    able.installations.acp_goose[0].logout_available = true;
    await db.pool.query(`UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`, [hostId, JSON.stringify(able)]);
    const logouts: Record<string, unknown>[] = [];
    const answerLogout = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (frame.type !== "login_open") return;
      logouts.push(frame);
      socket.send(JSON.stringify({ type: "login_exit", session_id: frame.session_id, exit_code: 0, logged_in: false }));
    };
    socket.addEventListener("message", answerLogout);
    const logout = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream?login_action=logout`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    socket.removeEventListener("message", answerLogout);
    expect(logout.statusCode).toBe(200);
    expect(logout.body).toContain('"logged_in":false');
    expect(logouts).toMatchObject([{ installation: "managed:1.2.3", login_action: "logout", login: null }]);
    await db.pool.query(`UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`, [hostId, JSON.stringify(before)]);
    const badAction = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream?login_action=bogus`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(badAction.statusCode).toBe(400);
    const seen: Record<string, unknown>[] = [];
    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      seen.push(frame);
      if (frame.type === "login_open" && frame.login_action !== "guided") {
        expect(frame).toMatchObject({
          runtime_key: "acp_goose", installation: "managed:1.2.3", login: null, argv: ["acp_goose"],
          auth_method: { id: "device", type: "terminal", args: ["login"] },
        });
        socket.send(JSON.stringify({ type: "login_output", session_id: frame.session_id, data: "code? " }));
        socket.send(JSON.stringify({ type: "login_callback_wanted", session_id: frame.session_id, port: 51601, authorize_url: "https://accounts.example/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51601%2F" }));
      }
      if (frame.type === "login_callback") {
        socket.send(JSON.stringify({ type: "login_output", session_id: frame.session_id, data: `callback:${String(frame.url)}\n` }));
      }
      if (frame.type === "login_input") {
        socket.send(JSON.stringify({ type: "login_output", session_id: frame.session_id, data: `got:${String(frame.data).trim()}\n` }));
        socket.send(JSON.stringify({ type: "login_exit", session_id: frame.session_id, exit_code: 0, logged_in: true }));
      }
    });
    const streamUrl = `${httpBaseUrl()}/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream?auth_method_id=device`;
    const response = await fetch(streamUrl, {
      headers: { cookie: `better-auth.session_token=${ADMIN_TOKEN}`, "sec-fetch-site": "same-origin" },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const events: Record<string, unknown>[] = [];
    const readUntil = async (predicate: () => boolean) => {
      while (!predicate()) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop() ?? "";
        for (const block of blocks) if (block.startsWith("data: ")) events.push(JSON.parse(block.slice(6)));
      }
    };
    await readUntil(() => events.some((event) => event.type === "output"));
    expect(events[0]).toMatchObject({ type: "output", data: "code? " });
    // The login announced a loopback redirect; a browser on another device
    // cannot reach it, so the address it landed on is delivered through the host.
    await readUntil(() => events.some((event) => event.type === "callback_wanted"));
    expect(events).toContainEqual({ type: "callback_wanted", port: 51601, authorize_url: "https://accounts.example/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A51601%2F" });
    const offsite = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/callback`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ url: "https://evil.example/?code=c" }),
    });
    expect(offsite.statusCode).toBe(422);
    const delivered = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/callback`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ url: "http://127.0.0.1:51601/?state=s&code=c" }),
    });
    expect(delivered.statusCode).toBe(204);
    await readUntil(() => events.some((event) => String(event.data ?? "").startsWith("callback:")));
    expect(events).toContainEqual({ type: "output", data: "callback:http://127.0.0.1:51601/?state=s&code=c\n" });
    const input = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/input`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ data: "abc\n" }),
    });
    expect(input.statusCode).toBe(204);
    // One message is bounded by the wire's LOGIN_INPUT_MAX_CHARS; larger is not typing.
    const oversized = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/input`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ data: "x".repeat(LOGIN_INPUT_MAX_CHARS + 1) }),
    });
    expect(oversized.statusCode).toBe(413);
    await readUntil(() => events.some((event) => event.type === "exit"));
    expect(events.map((event) => event.type)).toEqual(["output", "callback_wanted", "output", "output", "exit"]);
    expect(events[4]).toMatchObject({ exit_code: 0, logged_in: true });
    // After exit there is nothing to type into.
    const late = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/input`,
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ data: "x" }),
    });
    expect(late.statusCode).toBe(409);

    await db.pool.query(
      `UPDATE hosts SET capabilities_json = $2::jsonb WHERE id = $1`,
      [hostId, JSON.stringify({ runtimes: [], versions: {}, installations: { acp_goose: [{
        id: "managed:1.2.3", version: "1.2.3", logged_in: null,
        options: { config_options: [], session_available: null, auth_methods: [] },
      }] } })],
    );
    const unsupportedLogin = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/installations/acp_goose/managed:1.2.3/login/stream`,
      headers: { "sec-fetch-site": "same-origin" },
    });
    expect(unsupportedLogin.statusCode).toBe(422);
    expect(unsupportedLogin.json().detail).toMatch(/does not advertise a supported login method/);

    // A guided login: only for a runtime and a daemon that have one, over the
    // same session, and its links and outcome reach only the stream.
    const guidedUrl = (runtimeKey: string, flow = "device_code") =>
      `/api/v1/hosts/${hostId}/installations/${runtimeKey}/own/login/stream?login_action=guided&guided_flow=${flow}`;
    const refusal = async (url: string) => {
      const refused = await app!.inject({ method: "GET", url, headers: { "sec-fetch-site": "same-origin" } });
      return [refused.statusCode, refused.json().detail] as const;
    };
    expect((await refusal(guidedUrl("acp_goose")))[0]).toBe(422);
    expect((await refusal(guidedUrl("codex_cli", "telepathy")))[0]).toBe(400);
    expect(await refusal(guidedUrl("codex_cli"))).toEqual([409, "guided_login_host_update_required"]);
    await db.pool.query(`UPDATE hosts SET capabilities_json = capabilities_json || '{"guided_login":1}'::jsonb WHERE id = $1`, [hostId]);
    // Antigravity's came with a later daemon, which says so separately.
    setDynamicRuntimeAdapterSpecs([getRuntimeAdapterSpec("acp_goose")!, acpAgentRuntimeAdapterSpec({ id: "antigravity-acp", name: "Antigravity", description: "", version: "1.6.3",
      license: null, icon: null, repository: null, distribution: { kind: "npx", package: "antigravity-acp-test", args: [], env: {} }, enabled_at: new Date(0).toISOString(), enabled_by_user_id: null })]);
    expect(await refusal(guidedUrl("acp_antigravity_acp"))).toEqual([409, "guided_login_host_update_required"]);
    asUser(MEMBER);
    expect((await refusal(guidedUrl("codex_cli")))[0]).toBe(404);
    asUser(ADMIN);
    const guidedOpen: Record<string, unknown>[] = [];
    const guidedClosed: unknown[] = [];
    // A Host that offers a page that is not the vendor's: its own check is bypassed or broken.
    let offered: Record<string, unknown> = { kind: "device_code", url: "https://auth.openai.com/codex/device", user_code: "WXYZ-12345" };
    socket.addEventListener("message", (event) => {
      const frame = JSON.parse(String(event.data)) as Record<string, unknown>;
      if (frame.type === "login_close") guidedClosed.push(frame.session_id);
      if (frame.type !== "login_open" || frame.login_action !== "guided") return;
      guidedOpen.push(frame);
      socket.send(JSON.stringify({ type: "login_prompt", session_id: frame.session_id, prompt: offered }));
      socket.send(JSON.stringify({ type: "login_exit", session_id: frame.session_id, exit_code: 1, logged_in: null, outcome: "denied", detail: null }));
    });
    const guidedEvents = async (flow?: string) => {
      const guided = await fetch(`${httpBaseUrl()}${guidedUrl("codex_cli", flow)}`, {
        headers: { cookie: `better-auth.session_token=${ADMIN_TOKEN}`, "sec-fetch-site": "same-origin" },
      });
      return (await guided.text()).split("\n\n").filter((block) => block.startsWith("data: ")).map((block) => JSON.parse(block.slice(6)));
    };
    expect(await guidedEvents()).toEqual([
      { type: "prompt", prompt: { kind: "device_code", url: "https://auth.openai.com/codex/device", user_code: "WXYZ-12345" } },
      { type: "exit", exit_code: 1, logged_in: null, outcome: "denied", detail: null },
    ]);
    expect(guidedOpen).toEqual([expect.objectContaining({ runtime_key: "codex_cli", installation: "own", guided_flow: "device_code", auth_method: null })]);
    const official = "https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback";
    for (const prompt of [
      { kind: "device_code", url: "https://login.example.test/", user_code: "EVIL-00000" },
      { kind: "authorize", url: official, accepts_code: false, loopback_url: "https://login.example.test/", loopback_port: 1455 },
    ]) {
      offered = prompt;
      expect(await guidedEvents("browser")).toEqual([{ type: "exit", exit_code: 1, logged_in: null, outcome: "unavailable", detail: null }]);
      await vi.waitFor(() => expect(guidedClosed).toContain(guidedOpen.at(-1)!.session_id));
    }

    const obsoleteBindingRoute = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/runtime-provider-bindings`,
    });
    expect(obsoleteBindingRoute.statusCode).toBe(404);
    socket.close();
  });
});
