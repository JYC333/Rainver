import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ServerConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { providersModule } from "../src/modules/providers/index.js";
import { systemCommandsModule } from "../src/modules/systemCommands/index.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import { __setPlanUsageFetchForTests } from "../src/modules/providers/planUsage/service.js";
import { readSubscriptionUsage } from "../src/modules/hosts/subscriptionUsage.js";
import { hostsModule } from "../src/modules/hosts/index.js";
import { PgHostRepository } from "../src/modules/hosts/repository.js";
import { MIN_HOST_DAEMON_VERSION } from "../src/modules/hosts/daemonCompatibility.js";
import { normalizeHostCapabilities } from "../src/modules/hosts/capabilities.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { keyed, refused, succeeded } from "./support/systemCommandHarness.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";

/**
 * A CLI copy's API plan billing source (`providers/planUsage/links.ts`): the
 * person's own record per Space, re-derived on every read against the Host
 * management gate, the copies the Host reports and their usable plan connections.
 */
const db = useTestDatabase(import.meta.filename);
const space = randomUUID(), owner = randomUUID(), other = randomUUID(), secondSpace = randomUUID();
const host = randomUUID(), otherHost = randomUUID(), serverHost = randomUUID();
let home: string, config: ServerConfig, app: FastifyInstance, wsApp: FastifyInstance, minimax: string, minimaxGlobal: string, kimi: string, othersPlan: string;
const vendorFetch = vi.fn<typeof fetch>();
const copies = { installations: { acp_minimax_code: [{ id: "own" }], claude_code: [{ id: "own", logged_in: true }] } };
const linkUrl = (h: string, runtime: string, installation: string) => `/api/v1/providers/plan-usage/links/${h}/${runtime}/${encodeURIComponent(installation)}`;
const link = (h: string, runtime: string, installation: string, providerId: string) =>
  keyed(app, { method: "PUT", url: linkUrl(h, runtime, installation), payload: { provider_id: providerId } });
const unlink = (h: string, runtime: string, installation: string) => keyed(app, { method: "DELETE", url: linkUrl(h, runtime, installation) });
const as = (userId: string, spaceId = space) => __setAuthIdentityForTests({ spaceId, userId });
async function list(server: FastifyInstance = app) {
  const response = await server.inject({ method: "GET", url: "/api/v1/providers/plan-usage" });
  expect(response.statusCode, response.body).toBe(200);
  return response.json() as { items: Array<{ provider_id: string }>; cli_copies: Array<{ host_id: string; runtime_key: string; installation: string; state: string; provider_id: string | null }> };
}
const stateOf = async (h: string, runtime: string, installation = "own", server: FastifyInstance = app) =>
  (await list(server)).cli_copies.find(c => c.host_id === h && c.runtime_key === runtime && c.installation === installation);
/** A complete Host report through the daemon's own heartbeat writer, normalized as the WS route does. */
const report = (h: string, installations: Record<string, Array<{ id: string }>>) =>
  new PgHostRepository(db.pool).recordHeartbeat(h, { capabilities_json: normalizeHostCapabilities({ installations }) as unknown as Record<string, unknown> });

beforeAll(async () => {
  if (!db.available) return;
  home = await mkdtemp(join(tmpdir(), "rainver-plan-links-"));
  config = { databaseUrl: db.connectionUri, rainverHome: home } as ServerConfig;
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
  await seedSpaceOwnerProject(db.pool, { space: secondSpace, owner: other, project: randomUUID() });
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, other]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), secondSpace, owner]);
  for (const [id, user, kind] of [[host, owner, "remote"], [otherHost, other, "remote"], [serverHost, null, "server"]] as const) {
    await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'m','laptop',now(),now())`, [id, user ?? other]);
    await db.pool.query(
      `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$7,'online',$6::jsonb,now(),now())`,
      [id, user, id, `Host ${id.slice(0, 8)}`, kind, JSON.stringify(copies), kind === "server" ? "server" : "linux_native"]);
  }
  const store = resolveProviderCommandStore(config);
  const create = async (spaceId: string, userId: string, name: string, base_url: string) =>
    (await store.createProvider(spaceId, userId, { name, provider_type: "openai_compatible", base_url, api_key: `synthetic-${name}` }) as { id: string }).id;
  minimax = await create(space, owner, "Token Plan CN", "https://api.minimaxi.com/anthropic");
  minimaxGlobal = await create(space, owner, "Token Plan Global", "https://api.minimax.io/anthropic");
  kimi = await create(space, owner, "Kimi plan", "https://api.kimi.com/coding/v1");
  othersPlan = await create(space, other, "Other plan", "https://api.minimaxi.com/anthropic");
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, SERVER_DEBUG: "true" }), [providersModule, systemCommandsModule]);
  // The daemon's own socket, for the handshake a restarted Host really performs.
  wsApp = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, SERVER_DEBUG: "true", SERVER_TRUSTED_PROXY_HOST: "localhost" }), [hostsModule]);
  await wsApp.listen({ port: 0, host: "127.0.0.1" });
});
beforeEach(() => { __setPlanUsageFetchForTests(vendorFetch); as(owner); });
afterEach(() => { __setPlanUsageFetchForTests(null); __setAuthIdentityForTests(null); });
afterAll(async () => { await wsApp?.close(); await app?.close(); if (home) await rm(home, { recursive: true, force: true }); });

it("lists the copies on Hosts the person manages, unlinked, without asking a vendor or any Host", async () => {
  const listed = await list();
  expect(listed.cli_copies.map(c => [c.host_id, c.runtime_key, c.state])).toEqual([
    [host, "acp_minimax_code", "unlinked"], [host, "claude_code", "unlinked"],
  ]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it("shares one plan connection across copies, rebinds and unlinks, leaving native quota and Host reads unchanged", async () => {
  succeeded(await link(host, "acp_minimax_code", "own", minimax));
  succeeded(await link(host, "claude_code", "own", minimax));
  expect((await list()).cli_copies.map(c => [c.runtime_key, c.state, c.provider_id])).toEqual([
    ["acp_minimax_code", "linked", minimax], ["claude_code", "linked", minimax],
  ]);
  succeeded(await link(host, "acp_minimax_code", "own", minimaxGlobal));
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimaxGlobal });
  succeeded(await unlink(host, "claude_code", "own"));
  expect(await stateOf(host, "claude_code")).toMatchObject({ state: "unlinked", provider_id: null });
  // The CLI quota projection and its cache are untouched: MiniMax Code still has no Host reader.
  const usage = await readSubscriptionUsage(db.pool, owner, false);
  expect(usage.unsupported.map(c => c.runtime_key)).toEqual(["acp_minimax_code"]);
  expect((await db.pool.query("SELECT 1 FROM host_runtime_usage WHERE host_id=$1", [host])).rows).toEqual([]);
  expect(vendorFetch).not.toHaveBeenCalled();
});

it("refuses Hosts, copies and plan connections the person does not manage or own", async () => {
  expect(refused(await link(otherHost, "acp_minimax_code", "own", minimax), 404)).toBe("operation_not_found");
  expect(refused(await link(serverHost, "acp_minimax_code", "own", minimax), 404)).toBe("operation_not_found");
  expect(refused(await link(host, "acp_minimax_code", "managed:9.9.9", minimax), 404)).toBe("operation_not_found");
  expect(refused(await link(host, "acp_minimax_code", "own", othersPlan), 404)).toBe("operation_not_found");
  expect(refused(await link(host, "acp_minimax_code", "own", kimi), 422)).toBe("operation_invalid_input");
  expect(refused(await unlink(otherHost, "acp_minimax_code", "own"), 404)).toBe("operation_not_found");
  as(other);
  expect(refused(await link(host, "acp_minimax_code", "own", othersPlan), 404)).toBe("operation_not_found");
  // Another member of the Space never sees the owner's copies or links.
  expect((await list()).cli_copies.every(c => c.host_id === otherHost)).toBe(true);
});

it("keeps links per Space and reads a lost connection as unavailable, never as another account", async () => {
  succeeded(await link(host, "acp_minimax_code", "own", minimax));
  as(owner, secondSpace);
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "unlinked" });
  as(owner);
  await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  try {
    expect(await stateOf(host, "acp_minimax_code")).toEqual(expect.objectContaining({ state: "unavailable", provider_id: null }));
    expect(refused(await link(host, "claude_code", "own", minimax), 404)).toBe("operation_not_found");
  } finally { await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1 AND space_id=$2", [minimax, space]); }
  // A connection moved to another vendor's endpoint no longer counts.
  await db.pool.query("UPDATE model_providers SET base_url='https://api.kimi.com/coding/v1' WHERE id=$1", [minimax]);
  try { expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "unavailable", provider_id: null }); }
  finally { await db.pool.query("UPDATE model_providers SET base_url='https://api.minimaxi.com/anthropic' WHERE id=$1", [minimax]); }
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
});

it("drops the link when the copy is removed, the Host changes hands or is revoked", async () => {
  succeeded(await link(host, "acp_minimax_code", "own", minimax));
  await db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1", [host, JSON.stringify({ installations: { claude_code: [{ id: "own" }] } })]);
  expect(await stateOf(host, "acp_minimax_code")).toBeUndefined();
  // A later write prunes the absent copy's entry, so a reinstall starts unlinked.
  succeeded(await unlink(host, "claude_code", "own"));
  await db.pool.query("UPDATE hosts SET capabilities_json=$2::jsonb WHERE id=$1", [host, JSON.stringify(copies)]);
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "unlinked" });
  succeeded(await link(host, "acp_minimax_code", "own", minimax));
  await db.pool.query("UPDATE hosts SET status='revoked' WHERE id=$1", [host]);
  try {
    expect(await stateOf(host, "acp_minimax_code")).toBeUndefined();
    expect(refused(await unlink(host, "acp_minimax_code", "own"), 404)).toBe("operation_not_found");
  } finally { await db.pool.query("UPDATE hosts SET status='online' WHERE id=$1", [host]); }
  await db.pool.query("UPDATE hosts SET owner_user_id=$2 WHERE id=$1", [host, other]);
  try {
    expect(await stateOf(host, "acp_minimax_code")).toBeUndefined();
    as(other);
    // The new owner does not inherit the previous owner's choice.
    expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "unlinked" });
  } finally { await db.pool.query("UPDATE hosts SET owner_user_id=$2 WHERE id=$1", [host, owner]); }
});

it("a copy that leaves a Host report and returns under the same id starts unlinked, with no link write in between", async () => {
  await report(host, copies.installations);
  succeeded(await link(host, "acp_minimax_code", "own", minimax));
  succeeded(await link(host, "claude_code", "own", minimax));
  const hosts = new PgHostRepository(db.pool);
  // Repeated reports, liveness, reports without capabilities and offline keep the link.
  await report(host, copies.installations);
  await hosts.recordLiveness(host);
  await hosts.recordHeartbeat(host, {});
  await hosts.markOffline(host);
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
  // Another CLI leaving and returning does not touch this copy's link.
  await report(host, { acp_minimax_code: [{ id: "own" }] });
  await report(host, copies.installations);
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await stateOf(host, "claude_code")).toMatchObject({ state: "unlinked", provider_id: null });
  // The copy itself leaves and comes back: no GET, PUT or DELETE in between.
  await report(host, { claude_code: [{ id: "own" }] });
  await report(host, copies.installations);
  expect(await stateOf(host, "acp_minimax_code")).toMatchObject({ state: "unlinked", provider_id: null });
});

it("a reported version change and return without verified upgrade commands starts unlinked", async () => {
  await report(host, { acp_minimax_code: [{ id: "managed:1.0.0" }] });
  succeeded(await link(host, "acp_minimax_code", "managed:1.0.0", minimax));
  await report(host, { acp_minimax_code: [{ id: "managed:1.1.0" }] });
  expect(await stateOf(host, "acp_minimax_code", "managed:1.1.0")).toMatchObject({ state: "unlinked" });
  await report(host, { acp_minimax_code: [{ id: "managed:1.0.0" }] });
  expect(await stateOf(host, "acp_minimax_code", "managed:1.0.0")).toMatchObject({ state: "unlinked", provider_id: null });
  await report(host, copies.installations);
});

it("the built-in Host's instance admin links a domestic plan, and a reinstall there also starts unlinked", async () => {
  const email = (await db.pool.query<{ email: string }>("SELECT email FROM users WHERE id=$1", [owner])).rows[0]!.email;
  const adminApp = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home, SERVER_DEBUG: "true", INSTANCE_ADMIN_EMAIL: email }), [providersModule, systemCommandsModule]);
  try {
    const url = linkUrl(serverHost, "acp_minimax_code", "own");
    succeeded(await keyed(adminApp, { method: "PUT", url, payload: { provider_id: minimax } }));
    expect(await stateOf(serverHost, "acp_minimax_code", "own", adminApp)).toMatchObject({ state: "linked", provider_id: minimax });
    await report(serverHost, { claude_code: [{ id: "own" }] });
    await report(serverHost, copies.installations);
    expect(await stateOf(serverHost, "acp_minimax_code", "own", adminApp)).toMatchObject({ state: "unlinked", provider_id: null });
    // Without the admin role the built-in Host is not managed at all.
    expect(await stateOf(serverHost, "acp_minimax_code")).toBeUndefined();
  } finally { await adminApp.close(); }
  expect(vendorFetch).not.toHaveBeenCalled();
});

it("a revoked Host's links are gone for good: its reports are refused, so the copy cannot come back", async () => {
  const fresh = randomUUID();
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'m','laptop',now(),now())`, [fresh, owner]);
  await db.pool.query(`INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, capabilities_json, created_at, updated_at)
    VALUES ($1,$2,$1,'Fresh','remote','linux_native','online',$3::jsonb,now(),now())`, [fresh, owner, JSON.stringify(copies)]);
  succeeded(await link(fresh, "acp_minimax_code", "own", minimax));
  expect(await new PgHostRepository(db.pool).revoke(owner, fresh)).toBe(true);
  expect(await stateOf(fresh, "acp_minimax_code")).toBeUndefined();
  expect(await report(fresh, copies.installations)).toBe(false);
  expect(refused(await link(fresh, "acp_minimax_code", "own", minimax), 404)).toBe("operation_not_found");
});

it("a report with duplicate, empty, padded or over-long copy ids still lands; only linkable ids get one generation each", async () => {
  const long = "x".repeat(65), longRuntime = "r".repeat(65);
  const mixed = (extra: Array<{ id: string }>) => ({
    acp_minimax_code: [{ id: "own" }, { id: "own" }, ...extra, { id: long }, { id: "" }, { id: " padded" }],
    claude_code: [{ id: "own" }],
    [longRuntime]: [{ id: "own" }],
  });
  const fresh = [{ id: "managed:2.0.0" }, { id: "managed:2.0.0" }];
  await report(host, copies.installations);
  // New, repeated and unstorable ids in one report: the heartbeat commits.
  expect(await report(host, mixed(fresh))).toBe(true);
  const stored = (await db.pool.query<{ capabilities_json: { installations: Record<string, Array<{ id: string }>> } }>("SELECT capabilities_json FROM hosts WHERE id=$1", [host])).rows[0]!;
  // The Host's report itself is kept as sent: nothing truncated or dropped for other readers.
  expect(stored.capabilities_json.installations.acp_minimax_code!.map(c => c.id)).toEqual(["own", "own", "managed:2.0.0", "managed:2.0.0", long, "", " padded"]);
  expect(stored.capabilities_json.installations[longRuntime]).toHaveLength(1);
  const rows = (await db.pool.query<{ runtime_key: string; installation: string }>(
    "SELECT runtime_key, installation FROM host_cli_copy_generations WHERE host_id=$1 ORDER BY runtime_key, installation", [host])).rows;
  // Earlier reappearances leave their rows; what this report added is one row per linkable key.
  expect(rows.filter(r => r.installation === "managed:2.0.0")).toHaveLength(1);
  expect(rows.every(r => r.runtime_key !== longRuntime && ["own", "managed:2.0.0"].includes(r.installation))).toBe(true);
  expect(new Set(rows.map(r => `${r.runtime_key}/${r.installation}`)).size).toBe(rows.length);
  const listed = (await list()).cli_copies.filter(c => c.host_id === host);
  expect(listed.map(c => [c.runtime_key, c.installation])).toEqual([["acp_minimax_code", "managed:2.0.0"], ["acp_minimax_code", "own"], ["claude_code", "own"]]);
  // The new copy links; the same report again (duplicates included) keeps it.
  succeeded(await link(host, "acp_minimax_code", "managed:2.0.0", minimax));
  expect(await report(host, mixed(fresh))).toBe(true);
  expect(await stateOf(host, "acp_minimax_code", "managed:2.0.0")).toMatchObject({ state: "linked", provider_id: minimax });
  // It leaves and returns, still among duplicates and bad ids: a new copy to its old link.
  expect(await report(host, mixed([]))).toBe(true);
  expect(await report(host, mixed(fresh))).toBe(true);
  expect(await stateOf(host, "acp_minimax_code", "managed:2.0.0")).toMatchObject({ state: "unlinked", provider_id: null });
  expect((await db.pool.query("SELECT 1 FROM host_cli_copy_generations WHERE host_id=$1 AND installation='managed:2.0.0'", [host])).rowCount).toBe(1);
  await report(host, copies.installations);
});

/**
 * The daemon's own socket, as a restarted Host uses it: `hello` goes out
 * before `hello_ack` names the probes, so nothing was looked for and no
 * installation is named; the complete heartbeat follows. Each frame is sent
 * and its acknowledgement awaited, so the report is committed when the
 * exchange returns.
 */
const DAEMON_INFO = {
  platform: "linux", arch: "x64", daemon_version: MIN_HOST_DAEMON_VERSION,
  environment_kind: "linux_native", workspace_reports: [], managed_workspaces: [], ambient_sessions: [],
};
/** What a daemon that has no probe catalog yet reports: `git` only, no copy. */
const unprobed = { runtimes: ["git"], versions: { git: "git version 2.44" }, installations: {}, managed_cli_updates: true };
const probed = (installations: Record<string, Array<{ id: string }>>) => ({ ...unprobed, installations });
/** The copies this suite's Hosts report, by id. */
const copyIds = { acp_minimax_code: ["own"], claude_code: ["own"] };
const stated = (runtime_probes_applied?: boolean) => runtime_probes_applied === undefined ? {} : { runtime_probes_applied };
const helloFrame = (token: string, capabilities_json: Record<string, unknown>, runtime_probes_applied?: boolean) =>
  ({ type: "hello", token, ...DAEMON_INFO, capabilities_json, ...stated(runtime_probes_applied) });
const heartbeatFrame = (capabilities_json: Record<string, unknown>, runtime_probes_applied?: boolean) =>
  ({ type: "heartbeat", ...DAEMON_INFO, capabilities_json, ...stated(runtime_probes_applied) });
const generations = async (h: string) => (await db.pool.query<{ runtime_key: string; installation: string; generation: string }>(
  "SELECT runtime_key, installation, generation FROM host_cli_copy_generations WHERE host_id=$1 ORDER BY runtime_key, installation", [h])).rows;
const reportedIds = async (h: string) => {
  const row = (await db.pool.query<{ capabilities_json: { installations: Record<string, Array<{ id: string }>> } }>(
    "SELECT capabilities_json FROM hosts WHERE id=$1", [h])).rows[0]!;
  return Object.fromEntries(Object.entries(row.capabilities_json.installations).map(([key, value]) => [key, value.map(copy => copy.id)]));
};
/** A paired Host this person manages, with the bearer token its daemon connects with. */
async function seedDaemonHost(id: string, token: string): Promise<void> {
  await db.pool.query(`INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at) VALUES ($1,$2,'m','laptop',now(),now())`, [id, owner]);
  await db.pool.query(
    `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, token_hash, capabilities_json, created_at, updated_at)
     VALUES ($1,$2,$1,$5,'remote','linux_native','online',$3,$4::jsonb,now(),now())`,
    [id, owner, createHash("sha256").update(token).digest("hex"), JSON.stringify(copies), `Daemon host ${id.slice(0, 8)}`]);
}
async function daemonExchange(token: string, frames: Array<Record<string, unknown>>): Promise<void> {
  const address = wsApp.server.address();
  if (!address || typeof address === "string") throw new Error("the daemon app is not listening on a TCP address");
  const socket = new (WebSocket as unknown as {
    new (url: string, init: { headers: Record<string, string> }): WebSocket;
  })(`ws://127.0.0.1:${address.port}/internal/hosts/ws`, { headers: { Authorization: `Bearer ${token}` } });
  const answer = (type: string) => new Promise<void>((resolve, reject) => {
    const onMessage = (event: MessageEvent) => {
      const frame = JSON.parse(String(event.data)) as { type?: string; detail?: string };
      if (frame.type !== type && frame.type !== "error") return;
      clearTimeout(timer);
      socket.removeEventListener("message", onMessage);
      frame.type === "error" ? reject(new Error(`daemon frame refused: ${frame.detail}`)) : resolve();
    };
    const timer = setTimeout(() => {
      socket.removeEventListener("message", onMessage);
      reject(new Error(`timed out waiting for ${type}`));
    }, 5000);
    socket.addEventListener("message", onMessage);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out opening the daemon socket")), 5000);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("the daemon socket failed")); }, { once: true });
    });
    for (const frame of frames) {
      const acknowledged = answer(frame.type === "hello" ? "hello_ack" : "heartbeat_ack");
      socket.send(JSON.stringify(frame));
      await acknowledged;
    }
  } finally {
    socket.close();
  }
}

it("a restarted Host's unprobed hello keeps the last inventory, its generations and the person's links", async () => {
  const cold = randomUUID(), token = "cold-start-daemon-token";
  await seedDaemonHost(cold, token);
  // This copy already has a generation row; the other was never away.
  await report(cold, { claude_code: [{ id: "own" }] });
  await report(cold, copies.installations);
  succeeded(await link(cold, "acp_minimax_code", "own", minimax));
  succeeded(await link(cold, "claude_code", "own", minimax));
  const before = await generations(cold);

  await daemonExchange(token, [helloFrame(token, unprobed, false)]);
  expect(await stateOf(cold, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await stateOf(cold, "claude_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await generations(cold)).toEqual(before);
  // Only link identity survives. No stale copy may be offered for dispatch.
  expect(await reportedIds(cold)).toEqual({});
  expect((await db.pool.query<{ capabilities_json: { managed_cli_updates?: boolean } }>("SELECT capabilities_json FROM hosts WHERE id=$1", [cold])).rows[0]!.capabilities_json.managed_cli_updates).toBe(true);

  // The complete heartbeat after hello_ack confirms the same copies; reporting it twice changes nothing.
  await daemonExchange(token, [
    helloFrame(token, unprobed, false),
    heartbeatFrame(probed(copies.installations), true),
    heartbeatFrame(probed(copies.installations), true),
  ]);
  expect(await stateOf(cold, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await stateOf(cold, "claude_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await generations(cold)).toEqual(before);

  expect(await reportedIds(cold)).toEqual(copyIds);

  // A complete heartbeat that really reports no copy removes it, and the same id coming back is another copy.
  await daemonExchange(token, [helloFrame(token, unprobed, false), heartbeatFrame(probed({}), true)]);
  expect(await stateOf(cold, "acp_minimax_code")).toBeUndefined();
  expect(await stateOf(cold, "claude_code")).toBeUndefined();
  await daemonExchange(token, [helloFrame(token, unprobed, false), heartbeatFrame(probed(copies.installations), true)]);
  expect(await stateOf(cold, "acp_minimax_code")).toMatchObject({ state: "unlinked", provider_id: null });
  expect(await stateOf(cold, "claude_code")).toMatchObject({ state: "unlinked", provider_id: null });
});

it("an older daemon's unmarked hello is read as unprobed, while its unmarked heartbeat still decides", async () => {
  const legacy = randomUUID(), token = "legacy-daemon-token";
  await seedDaemonHost(legacy, token);
  // No generation rows at all: this Host was linked before the table existed.
  succeeded(await link(legacy, "acp_minimax_code", "own", minimax));
  expect(await generations(legacy)).toEqual([]);

  await daemonExchange(token, [helloFrame(token, unprobed)]);
  expect(await stateOf(legacy, "acp_minimax_code")).toMatchObject({ state: "linked", provider_id: minimax });
  expect(await generations(legacy)).toEqual([]);
  expect(await reportedIds(legacy)).toEqual({});

  // A heartbeat always follows hello_ack, so an unmarked one is a complete report.
  await daemonExchange(token, [helloFrame(token, unprobed), heartbeatFrame(probed({}))]);
  expect(await stateOf(legacy, "acp_minimax_code")).toBeUndefined();
  await daemonExchange(token, [helloFrame(token, unprobed), heartbeatFrame(probed(copies.installations))]);
  expect(await stateOf(legacy, "acp_minimax_code")).toMatchObject({ state: "unlinked", provider_id: null });
});


it("a probed reconnect, even with an empty catalog, replaces the provisional copy baseline", async () => {
  const id = randomUUID(), token = "warm-daemon-token";
  await seedDaemonHost(id, token);
  succeeded(await link(id, "acp_minimax_code", "own", minimax));
  await daemonExchange(token, [helloFrame(token, unprobed, false)]);
  await daemonExchange(token, [helloFrame(token, probed(copies.installations))]);
  expect(await reportedIds(id)).toEqual(copyIds);
  expect(await stateOf(id, "acp_minimax_code")).toMatchObject({ state: "linked" });
  await daemonExchange(token, [helloFrame(token, probed({}), true)]);
  expect(await stateOf(id, "acp_minimax_code")).toBeUndefined();
  await daemonExchange(token, [helloFrame(token, probed(copies.installations), true)]);
  expect(await stateOf(id, "acp_minimax_code")).toMatchObject({ state: "unlinked" });
});

const runtime = "acp_minimax_code";
const inventory = (version: string, account = "personal") => ({
  [runtime]: [{ id: `managed:${version}`, version, logged_in: true, accounts: [{ id: account, kind: "oauth" }] }],
});
async function completedChange(h: string, before: string | null, to: string | null, rollback = false, started = new Date().toISOString()) {
  await db.pool.query(
    `INSERT INTO host_command_intents(id,space_id,host_id,user_id,kind,scope_key,status,frozen_json,effect_json,result_json,created_at,updated_at)
     VALUES (gen_random_uuid(),$1,$2,$3,$4,'test','succeeded',$5::jsonb,'{}',$6::jsonb,$7,now())`,
    [space, h, owner, rollback ? "runtime_rollback" : to ? "runtime_install" : "runtime_uninstall",
      JSON.stringify({ runtime_key: runtime, before_version: before, ...(rollback ? { variant: "tool" } : {}) }),
      JSON.stringify({ installation: `managed:${to ?? before}` }), started]);
}

it("keeps a managed link across verified upgrade, cold restart and rollback, including other link writes and explicit unlink", async () => {
  const h = randomUUID(), token = randomUUID();
  await seedDaemonHost(h, token);
  await report(h, inventory("0.8.8"));
  succeeded(await link(h, runtime, "managed:0.8.8", minimax));
  await completedChange(h, "0.8.8", "0.9.1");
  await report(h, inventory("0.9.1"));
  const current = await stateOf(h, runtime, "managed:0.9.1");
  expect(current).toMatchObject({ state: "linked", provider_id: minimax });
  expect(current).not.toHaveProperty("planEpoch");
  as(owner, secondSpace);
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "unlinked" });
  as(owner);
  succeeded(await link(host, "claude_code", "own", minimaxGlobal));
  await daemonExchange(token, [helloFrame(token, unprobed, false), heartbeatFrame(probed(inventory("0.9.1")), true)]);
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "linked", provider_id: minimax });
  await completedChange(h, "0.9.1", "0.8.8", true);
  await report(h, inventory("0.8.8"));
  expect(await stateOf(h, runtime, "managed:0.8.8")).toMatchObject({ state: "linked", provider_id: minimax });
  await completedChange(h, "0.8.8", "0.9.1");
  await report(h, inventory("0.9.1"));
  succeeded(await unlink(h, runtime, "managed:0.9.1"));
  await completedChange(h, "0.9.1", "0.8.8", true);
  await report(h, inventory("0.8.8"));
  expect(await stateOf(h, runtime, "managed:0.8.8")).toMatchObject({ state: "unlinked" });
});

it("recovers a pre-fix saved link without rewriting it and respects an explicit rebind on the new version", async () => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  await completedChange(h, "0.8.8", "0.9.1");
  await db.pool.query("UPDATE hosts SET capabilities_json=$2 WHERE id=$1", [h, { installations: inventory("0.9.1") }]);
  const legacy = { host_id: h, runtime_key: runtime, installation: "managed:0.8.8", generation: randomUUID(),
    linked_at: new Date(Date.now() - 60_000).toISOString(), provider_id: minimax };
  const scope = `${space}:${owner}`;
  // Seed the old persisted shape, including absence of any continuity metadata.
  await db.pool.query(`INSERT INTO settings(id,scope_type,scope_id,settings_key,settings_json,created_at,updated_at)
    VALUES(gen_random_uuid(),'space_user',$1,'usage.cli_plan_links',$2,now(),now())
    ON CONFLICT(scope_type,scope_id,settings_key) DO UPDATE SET settings_json=excluded.settings_json`, [scope, { links: [legacy] }]);
  await report(h, inventory("0.9.1"));
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "linked", provider_id: minimax });
  expect((await db.pool.query("SELECT settings_json FROM settings WHERE scope_id=$1 AND settings_key='usage.cli_plan_links'", [scope])).rows[0].settings_json).toEqual({ links: [legacy] });
  succeeded(await link(h, runtime, "managed:0.9.1", minimaxGlobal));
  await completedChange(h, "0.9.1", "0.8.8", true);
  await report(h, inventory("0.8.8"));
  expect(await stateOf(h, runtime, "managed:0.8.8")).toMatchObject({ state: "linked", provider_id: minimaxGlobal });
});

it.each(["gap", "account", "reinstall", "broken chain"])("does not inherit a managed link after a %s", async reason => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  await report(h, inventory("0.8.8"));
  succeeded(await link(h, runtime, "managed:0.8.8", minimax));
  if (reason === "reinstall") await completedChange(h, "0.8.8", null);
  await completedChange(h, reason === "broken chain" ? "0.8.7" : "0.8.8", "0.9.1");
  await report(h, inventory("0.9.1"));
  if (reason === "gap") await report(h, {});
  if (reason === "account") await report(h, inventory("0.9.1", "other"));
  await report(h, inventory("0.9.1"));
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "unlinked", provider_id: null });
});

it("keeps a managed link while its login cannot be read, and drops it once signed out", async () => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  const login = (logged_in: boolean | null) => ({ [runtime]: [{ id: "managed:0.9.1", version: "0.9.1", logged_in }] });
  await report(h, login(true));
  succeeded(await link(h, runtime, "managed:0.9.1", minimax));
  for (const state of [null, true, null]) {
    await report(h, login(state));
    expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "linked", provider_id: minimax });
  }
  // Signed out behind the unreadable state: whoever signs in next may be billed elsewhere.
  await report(h, login(false));
  await report(h, login(true));
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "unlinked", provider_id: null });
});

it("preserves the old choice while a new inventory is ahead of the upgrade receipt", async () => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  await report(h, inventory("0.8.8"));
  succeeded(await link(h, runtime, "managed:0.8.8", minimax));
  await report(h, inventory("0.9.1"));
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "unlinked" });
  succeeded(await link(host, "claude_code", "own", minimaxGlobal));
  await completedChange(h, "0.8.8", "0.9.1");
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "linked", provider_id: minimax });
  await db.pool.query("UPDATE model_provider_space_grants SET enabled=false WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  try {
    expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "unavailable", provider_id: null });
  } finally {
    await db.pool.query("UPDATE model_provider_space_grants SET enabled=true WHERE provider_id=$1 AND space_id=$2", [minimax, space]);
  }
});

it("rejects the same managed version removed and reinstalled between heartbeats", async () => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  await report(h, inventory("0.8.8"));
  succeeded(await link(h, runtime, "managed:0.8.8", minimax));
  await completedChange(h, "0.8.8", null);
  await completedChange(h, null, "0.8.8");
  await report(h, inventory("0.8.8"));
  expect(await stateOf(h, runtime, "managed:0.8.8")).toMatchObject({ state: "unlinked", provider_id: null });
  succeeded(await link(h, runtime, "managed:0.8.8", minimaxGlobal));
  expect(await stateOf(h, runtime, "managed:0.8.8")).toMatchObject({ state: "linked", provider_id: minimaxGlobal });
});

it("keeps a new selection made after the upgraded inventory but before command settlement", async () => {
  const h = randomUUID();
  await seedDaemonHost(h, randomUUID());
  await report(h, inventory("0.8.8"));
  succeeded(await link(h, runtime, "managed:0.8.8", minimax));
  const started = new Date().toISOString();
  await report(h, inventory("0.9.1"));
  succeeded(await link(h, runtime, "managed:0.9.1", minimaxGlobal));
  await completedChange(h, "0.8.8", "0.9.1", false, started);
  expect(await stateOf(h, runtime, "managed:0.9.1")).toMatchObject({ state: "linked", provider_id: minimaxGlobal });
});
