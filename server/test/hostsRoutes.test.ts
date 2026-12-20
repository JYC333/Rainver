import { randomUUID } from 'node:crypto';
import {__setAcpRegistryForTests} from "../src/modules/acpAgents/registry.js";
import { OwnCliReleases, ownCliReleases } from "../src/modules/hosts/ownCliReleases.js";
import { isOwnCliUpdateRuntimeKey } from "@rainver/protocol";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { hostsModule } from "../src/modules/hosts/index.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests, __setAuthRepositoryForTests, type AuthRepository } from "../src/modules/auth/identity.js";
import type { CurrentUser } from "../src/modules/auth/identity.js";
import { ensureDefaultRuntimeProfile, seedMainlineRoomsForAllProjects } from "./support/domainSeeds.js";
import { __resetHostRegisterRateLimitForTests, HOST_REGISTER_MAX_ATTEMPTS } from "../src/modules/hosts/pairingRateLimit.js";
import { __setHostRepositoryForTests, PgHostRepository } from "../src/modules/hosts/repository.js";
import { sharedHostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import { SERVER_OPENCODE_RELEASE } from "../src/modules/runtimeAdapters/opencodeRelease.js";
import { MIN_HOST_DAEMON_VERSION } from "../src/modules/hosts/daemonCompatibility.js";
import { supportsRuntimeBackendMode } from "../src/modules/runtimeAdapters/runtimeDefinitions.js";
import { hostCommandHarness, seedHostCommandSpace } from "./support/hostCommandHarness.js";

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

// Real-Postgres coverage for the hosts HTTP surface (pairing-code issue ->
// daemon register -> owner-scoped list -> revoke). Auth identity resolution
// is stubbed (a fixed bearer-token -> user map), matching this route's own
// `getCurrentUser`/`sessionTokenFromRequest` pattern (mirrors `spaces`
// routes, which is the correct pattern for a user-scoped, not
// Space-scoped, resource) — hosts persistence itself stays on the real
// test-Postgres container, per this repo's real-DB testing policy.

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OWNER_TOKEN = "owner-session-token";
const OTHER_TOKEN = "other-session-token";

let app: FastifyInstance | undefined;
let commands: ReturnType<typeof hostCommandHarness> | undefined;
const SPACE = "host-route-space";

function stubAuth(): AuthRepository {
  const users: Record<string, CurrentUser> = {
    [OWNER_TOKEN]: {
      id: OWNER,
      email: null,
      display_name: "Owner",
      avatar_url: null,
      is_instance_admin: false,
      created_at: new Date().toISOString(),
      default_space_id: null, last_login_at: null,
    },
    [OTHER_TOKEN]: {
      id: OTHER_USER,
      email: null,
      display_name: "Other",
      avatar_url: null,
      is_instance_admin: false,
      created_at: new Date().toISOString(),
      default_space_id: null, last_login_at: null,
    },
  };
  const notImplemented = () => {
    throw new Error("not implemented in this fake — hosts routes only call getCurrentUser");
  };
  return {
    resolveIdentity: notImplemented,
    async getCurrentUser(sessionToken?: string) {
      const user = sessionToken ? users[sessionToken] : undefined;
      if (!user) return { statusCode: 401, detail: "Not authenticated" };
      return user;
    },
    getUserSpaces: notImplemented,
    getSpaceForUser: notImplemented,
    logout: notImplemented,
  } as unknown as AuthRepository;
}

function authCookie(token: string): string {
  return `better-auth.session_token=${token}`;
}

function httpBaseUrl(): string {
  const address = app!.server.address();
  if (!address || typeof address === "string") throw new Error("server is not listening on a TCP address");
  return `http://127.0.0.1:${address.port}`;
}

function hostSocket(token?: string): WebSocket {
  const url = `${httpBaseUrl().replace(/^http/, "ws")}/internal/hosts/ws`;
  if (!token) return new WebSocket(url);
  return new (WebSocket as unknown as {
    new (url: string, init: { headers: Record<string, string> }): WebSocket;
  })(url, { headers: { Authorization: `Bearer ${token}` } });
}

const db = useTestDatabase(import.meta.filename);

beforeAll(async () => {
  if (!db.available) return;
  // "localhost" is the trusted proxy, so forwarded headers from inject() and the
  // test's own socket are believed — a callback address that ignores them has
  // to ignore them even then.
  app = buildModuleServer(loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    SERVER_TRUSTED_PROXY_HOST: "localhost",
    INSTANCE_ADMIN_EMAIL: "instance-admin@example.test",
  }), [hostsModule]);
  commands = hostCommandHarness(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri, INSTANCE_ADMIN_EMAIL: "instance-admin@example.test" }));
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterEach(() => {
  __setAcpRegistryForTests(null);
  vi.restoreAllMocks();
  __setAuthIdentityForTests(null);
  __setAuthRepositoryForTests(null);
  __setHostRepositoryForTests(null);
  __resetHostRegisterRateLimitForTests();
});

beforeEach(async () => {
  // This suite tests the pre-refresh registry contract, independently of worker order.
  __setAcpRegistryForTests([]);
  vi.spyOn(ownCliReleases, "peek").mockImplementation((runtimeKey) => isOwnCliUpdateRuntimeKey(runtimeKey) ? "9.8.7" : null);
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["host_command_intents", "jobs", "runs", "agent_versions", "agents", "hosts", "projects", "spaces", "users"],
    { cascade: true },
  );
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system'), ($2, 'Other', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [OWNER, OTHER_USER],
  );
  // Host commands are core operations: their actor is a live member of the request Space.
  await seedHostCommandSpace(db.pool, SPACE, [{ user: OWNER }, { user: OTHER_USER }]);
});

describe("hosts routes", () => {
  it("allows only the paired Host owner to update a supported own CLI and records success", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({ method: "POST", url: "/api/v1/hosts/pairing-codes", headers: { cookie: authCookie(OWNER_TOKEN) }, payload: { name: "Own updater" } });
    const register = await app.inject({ method: "POST", url: "/api/v1/hosts/register", payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO } });
    expect(register.statusCode).toBe(201);
    const hosts = await app.inject({ method: "GET", url: "/api/v1/hosts", headers: { cookie: authCookie(OWNER_TOKEN) } });
    const hostId = hosts.json().items.find((host: { name: string }) => host.name === "Own updater").id;
    const url = `/api/v1/hosts/${hostId}/installations/codex_cli/own/update`;
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OTHER_USER });
    // Not their Host: the hidden 404, and nothing is admitted.
    expect((await commands!.submit(app, { method: "POST", url })).statusCode).toBe(404);
    const operationsUrl = `/api/v1/hosts/${hostId}/tool-operations`;
    expect((await app.inject({ method: "GET", url: operationsUrl, headers: { cookie: authCookie(OTHER_TOKEN) } })).statusCode).toBe(404);
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const operations = vi.spyOn(sharedHostConnectionRegistry, "toolOperations")
      .mockReturnValue([{ runtime_key: "codex_cli", action: "update_own_tool" }]);
    try {
      const status = await app.inject({ method: "GET", url: operationsUrl, headers: { cookie: authCookie(OWNER_TOKEN) } });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toEqual({ items: [{ runtime_key: "codex_cli", action: "update_own_tool" }] });
      expect(operations).toHaveBeenCalledWith(hostId);
    } finally { operations.mockRestore(); }
    await db.pool.query("UPDATE hosts SET daemon_version = $2 WHERE id = $1", [hostId, MIN_HOST_DAEMON_VERSION]);
    vi.spyOn(sharedHostConnectionRegistry, "isOnline").mockReturnValue(true);
    const action = vi.spyOn(sharedHostConnectionRegistry, "requestToolAction")
      .mockResolvedValueOnce({ ok: true, error: null, installation: "own", from_version: "1.2.0", to_version: "1.2.0" })
      .mockResolvedValueOnce({ ok: true, error: null, installation: "own", from_version: "1.2.0", to_version: "1.3.0" });
    const upgrades = async () => (await app!.inject({ method: "GET", url: "/api/v1/hosts/runtime-changes", headers: { cookie: authCookie(OWNER_TOKEN) } }))
      .json().items.filter((row: { host_id: string; action: string }) => row.host_id === hostId && row.action === "upgrade");
    // Already current: reported, but not listed as a change. A daemon without command receipts gets the bare frame once.
    const unchanged = await commands!.run(app, { method: "POST", url }, hostId);
    expect(unchanged.status).toMatchObject({ status: "succeeded", result: { changed: false, from_version: "1.2.0", to_version: "1.2.0" } });
    expect(action).toHaveBeenCalledWith(hostId, "update_own_tool", { runtime_key: "codex_cli" });
    expect(await upgrades()).toEqual([]);
    const changed = await commands!.run(app, { method: "POST", url }, hostId);
    expect(changed.status).toMatchObject({ status: "succeeded", result: { changed: true } });
    expect(await upgrades()).toMatchObject([{ from_version: "1.2.0", to_version: "1.3.0" }]);
    await db.pool.query(
      `UPDATE hosts SET capabilities_json = capabilities_json || '{"host_command_receipts":1}'::jsonb WHERE id = $1`,
      [hostId],
    );
    const journaled = vi.spyOn(sharedHostConnectionRegistry, "requestHostCommand").mockResolvedValueOnce({
      sent: true, outcome: "completed", replayed: false, error: null,
      result: { type: "tool_result", request_id: "receipt", ok: true, error: null, installation: "own", from_version: "1.3.0", to_version: "1.4.0" },
    });
    const withReceipt = await commands!.run(app, { method: "POST", url }, hostId);
    expect(journaled).toHaveBeenCalledWith(hostId, expect.objectContaining({
      command: { type: "update_own_tool", request_id: "pending", runtime_key: "codex_cli" },
      fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    }), expect.any(Number));
    expect(withReceipt.status).toMatchObject({ status: "succeeded", result: { changed: true, to_version: "1.4.0" } });
    // Only the issuing person reads the outcome.
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OTHER_USER });
    expect((await commands!.status(app, hostId, changed.receipt.id)).statusCode).toBe(404);
  });
  it("answers a directory listing lost to a disconnect as the Host being unreachable", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const issue = await app.inject({ method: "POST", url: "/api/v1/hosts/pairing-codes", headers: { cookie: authCookie(OWNER_TOKEN) }, payload: { name: "Browse disconnect" } });
    expect((await app.inject({ method: "POST", url: "/api/v1/hosts/register", payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO } })).statusCode).toBe(201);
    const hostId = (await app.inject({ method: "GET", url: "/api/v1/hosts", headers: { cookie: authCookie(OWNER_TOKEN) } }))
      .json().items.find((host: { name: string }) => host.name === "Browse disconnect").id;
    const listing = vi.spyOn(sharedHostConnectionRegistry, "listHostDirectories")
      .mockResolvedValueOnce({ ok: false, path: null, parent: null, dirs: [], truncated: false, error: "host_disconnected" } as never);
    try {
      const response = await app.inject({ method: "POST", url: `/api/v1/hosts/${hostId}/browse-directories`, headers: { cookie: authCookie(OWNER_TOKEN) }, payload: { path: "/home" } });
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ detail: "The host is offline or did not respond.", code: "host_disconnected" });
    } finally { listing.mockRestore(); }
  });
  it("lets ordinary members read Server Runtime health but forbids them from retrying provisioning", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    const hostId = await new PgHostRepository(db.pool).ensureServerHostId();
    __setAuthIdentityForTests({ spaceId: "host-route-space", userId: OTHER_USER });

    const status = await app.inject({
      method: "GET",
      url: `/api/v1/hosts/${hostId}/runtime-provisioning/opencode`,
    });
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({
      host_id: hostId,
      runtime_key: "opencode",
      installation: { state: "queued" },
    });

    // Managing the built-in Host is instance-admin work; a member gets the hidden 404 like any unmanaged Host.
    const retry = await commands!.submit(app, {
      method: "POST",
      url: `/api/v1/hosts/${hostId}/runtime-provisioning/opencode/retry`,
    });
    expect(retry.statusCode).toBe(404);
    expect(retry.json()).toMatchObject({ error: { code: "operation_not_found" } });
    expect((await db.pool.query(
      `SELECT 1 FROM host_runtime_provisioning WHERE host_id = $1 AND runtime_key = 'opencode'`,
      [hostId],
    )).rowCount).toBe(0);
  });

  it("reports each runtime's backend-mode support from the registry the server enforces", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    // The composer gates ModelProvider mode on this row. Derive it from the
    // AgentRuntimeDefinition. Do not derive it from anything else. That would
    // offer a mode Profile admission (`supportsRuntimeBackendMode`) answers
    // with 422.
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/runtime-definitions",
      headers: { cookie: authCookie(OWNER_TOKEN) },
    });
    expect(response.statusCode).toBe(200);
    const items = response.json().items as Array<Record<string, unknown>>;
    for (const item of items) {
      expect(item).not.toHaveProperty("provider_binding");
      expect(item).toMatchObject({
        supports_runtime_native: supportsRuntimeBackendMode(String(item.runtime_key), "runtime_native"),
        supports_model_provider: supportsRuntimeBackendMode(String(item.runtime_key), "model_provider"),
        latest_own_version: ["claude_code", "codex_cli"].includes(String(item.runtime_key)) ? "9.8.7" : null,
      });
    }
    expect(items.find((item) => item.runtime_key === "opencode")).toMatchObject({ supports_model_provider: true });
    expect(items.find((item) => item.runtime_key === "claude_code")).toMatchObject({ supports_model_provider: false });
  });

  it("rejects pairing-code issuance without a session", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    const response = await app.inject({ method: "POST", url: "/api/v1/hosts/pairing-codes", payload: { name: "Desktop" } });
    expect(response.statusCode).toBe(401);
  });

  it("runs the full pairing -> register -> list -> revoke flow", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());

    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Desktop" },
    });
    expect(issue.statusCode).toBe(201);
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    expect(hostId).toBeTruthy();
    expect(pairingCode).toBeTruthy();

    // No session cookie at all — the daemon authenticates with the pairing
    // code itself, not a user session.
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    expect(register.statusCode).toBe(201);
    expect(register.json()).toMatchObject({ host_id: hostId, name: "Desktop" });

    const reuse = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO },
    });
    expect(reuse.statusCode).toBe(401);

    const listAsOwner = await app.inject({
      method: "GET",
      url: "/api/v1/hosts",
      headers: { cookie: authCookie(OWNER_TOKEN) },
    });
    expect(listAsOwner.statusCode).toBe(200);
    const ownerItems = listAsOwner.json().items as Array<{ id: string; kind: string }>;
    expect(ownerItems.some((h) => h.id === hostId)).toBe(true);
    expect(ownerItems.some((h) => h.kind === "server")).toBe(true);

    const listAsOther = await app.inject({
      method: "GET",
      url: "/api/v1/hosts",
      headers: { cookie: authCookie(OTHER_TOKEN) },
    });
    expect(listAsOther.statusCode).toBe(200);
    const otherItems = listAsOther.json().items as Array<{ id: string }>;
    expect(otherItems.some((h) => h.id === hostId)).toBe(false);

    __setAuthIdentityForTests({ spaceId: SPACE, userId: OTHER_USER });
    const revokeAsOther = await commands!.submit(app, { method: "POST", url: `/api/v1/hosts/${hostId}/revoke` });
    expect(revokeAsOther.statusCode).toBe(404);

    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const key = "revoke-desktop";
    const revokeAsOwner = await commands!.submit(app, { method: "POST", url: `/api/v1/hosts/${hostId}/revoke` }, key);
    expect(revokeAsOwner.statusCode).toBe(200);
    expect(revokeAsOwner.json()).toEqual({ status: "succeeded", data: { host_id: hostId, space_id: SPACE, revoked: true } });
    // A lost answer is replayed to its owner even though the Host is now revoked; nobody else learns it.
    const replay = await commands!.submit(app, { method: "POST", url: `/api/v1/hosts/${hostId}/revoke` }, key);
    expect(replay.statusCode).toBe(200);
    expect(replay.json()).toEqual(revokeAsOwner.json());
    const again = await commands!.submit(app, { method: "POST", url: `/api/v1/hosts/${hostId}/revoke` });
    expect(again.statusCode).toBe(404);
  });

  it("rate-limits unauthenticated host registration attempts", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    for (let i = 0; i < HOST_REGISTER_MAX_ATTEMPTS; i += 1) {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/hosts/register",
        payload: { pairing_code: "bogus", ...HELLO_INFO },
      });
      expect(response.statusCode).toBe(401);
    }
    const limited = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: "bogus", ...HELLO_INFO },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({ error: "host_register_rate_limited" });
  });

  it("lets a bearer-authenticated host revoke itself and invalidates that token", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Self Unregistering Host" },
    });
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO },
    });
    const { host_id: hostId, token } = register.json();

    const noAuth = await app.inject({ method: "POST", url: "/api/v1/hosts/me/revoke" });
    expect(noAuth.statusCode).toBe(401);

    const revoke = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/revoke",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(revoke.statusCode).toBe(204);

    const row = await db.pool.query("SELECT status, token_hash FROM hosts WHERE id = $1", [hostId]);
    expect(row.rows[0]).toMatchObject({ status: "revoked", token_hash: null });
    const reuse = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${token}` },
    });
    expect(reuse.statusCode).toBe(401);
  });

  it("registers, lists, and removes a daemon-registered workspace by host bearer token", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ('workspace-space', 'Space', 'household', $1, now(), now())`,
      [OWNER],
    );
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ('workspace-project', 'workspace-space', $1, 'Project', 'active', now(), now())`,
      [OWNER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    // Project owner, but no longer an active member of the Project's Space.
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ('workspace-membership', 'workspace-space', $1, 'member', 'suspended', now(), now())`,
      [OWNER],
    );

    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Laptop" },
    });
    const { pairing_code: pairingCode } = issue.json();
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO },
    });
    const { token: hostToken } = register.json();

    const noAuth = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      payload: { project_id: "workspace-project", name: "mapping" },
    });
    expect(noAuth.statusCode).toBe(401);

    // The host token carries no request Space: the Project's Space must still
    // count the owner as an active member, Project ownership notwithstanding.
    const lapsedMember = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "workspace-project", name: "mapping" },
    });
    expect(lapsedMember.statusCode).toBe(404);
    await db.pool.query(`UPDATE space_memberships SET status = 'active' WHERE id = 'workspace-membership'`);

    const notWriter = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "no-such-project", name: "mapping" },
    });
    expect(notWriter.statusCode).toBe(404);

    const created = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "workspace-project", name: "mapping", display_path: "~/dev/mapping" },
    });
    expect(created.statusCode).toBe(201);
    const folder = created.json().data;
    expect(folder).toMatchObject({
      host_kind: "remote",
      root_path: null,
      display_path: "~/dev/mapping",
      registered_from: "daemon_registered",
    });

    const duplicate = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "workspace-project", name: "mapping" },
    });
    expect(duplicate.statusCode).toBe(409);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}` },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().items).toHaveLength(1);

    const remove = await app.inject({
      method: "DELETE",
      url: `/api/v1/hosts/me/workspaces/${folder.id}`,
      headers: { authorization: `Bearer ${hostToken}`, 'idempotency-key': randomUUID() },
    });
    expect(remove.statusCode).toBe(200);

    const listAfter = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostToken}` },
    });
    expect(listAfter.json().items).toHaveLength(0);
  });

  it("never lets one host's token list, create in, or remove another host's workspace", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ('cross-host-space', 'Space', 'household', $1, now(), now())`,
      [OWNER],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES (gen_random_uuid()::varchar, 'cross-host-space', $1, 'owner', 'active', now(), now())`,
      [OWNER],
    );
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ('cross-host-project', 'cross-host-space', $1, 'Project', 'active', now(), now())`,
      [OWNER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);

    async function pairAndRegister(name: string): Promise<string> {
      const issue = await app!.inject({
        method: "POST",
        url: "/api/v1/hosts/pairing-codes",
        headers: { cookie: authCookie(OWNER_TOKEN) },
        payload: { name },
      });
      const register = await app!.inject({
        method: "POST",
        url: "/api/v1/hosts/register",
        payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO },
      });
      return register.json().token as string;
    }

    const tokenA = await pairAndRegister("Host A");
    const tokenB = await pairAndRegister("Host B");

    const createdOnA = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${tokenA}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "cross-host-project", name: "only-on-a" },
    });
    expect(createdOnA.statusCode).toBe(201);
    const folderOnA = createdOnA.json().data;

    // Host B's token must see none of Host A's workspaces.
    const listFromB = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(listFromB.json().items).toHaveLength(0);

    // Host B's token must not be able to remove Host A's workspace.
    const removeFromB = await app.inject({
      method: "DELETE",
      url: `/api/v1/hosts/me/workspaces/${folderOnA.id}`,
      headers: { authorization: `Bearer ${tokenB}`, 'idempotency-key': randomUUID() },
    });
    expect(removeFromB.statusCode).toBe(404);

    // The workspace is still there, and only Host A's own token can remove it.
    const listFromA = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(listFromA.json().items).toHaveLength(1);
    const removeFromA = await app.inject({
      method: "DELETE",
      url: `/api/v1/hosts/me/workspaces/${folderOnA.id}`,
      headers: { authorization: `Bearer ${tokenA}`, 'idempotency-key': randomUUID() },
    });
    expect(removeFromA.statusCode).toBe(200);
  });

  it("rejects a raw (unexchanged) pairing code presented as a bearer token", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Never Exchanged" },
    });
    const { pairing_code: pairingCode } = issue.json();

    const asBearerToken = await app.inject({
      method: "GET",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${pairingCode}` },
    });
    expect(asBearerToken.statusCode).toBe(401);
  });

  it("uploads a diff/output for a Run bound to the caller's own workspace, and rejects another host's token (ADR 0016 D7)", async (ctx) => {
    if (!db.available || !app || !db.pool) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const now = new Date().toISOString();
    await db.pool.query(
      `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
       VALUES ('upload-space', 'Space', 'household', $1, now(), now())`,
      [OWNER],
    );
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES (gen_random_uuid()::varchar, 'upload-space', $1, 'owner', 'active', now(), now())`,
      [OWNER],
    );
    await db.pool.query(
      `INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at)
       VALUES ('upload-project', 'upload-space', $1, 'Project', 'active', now(), now())`,
      [OWNER],
    );
    await seedMainlineRoomsForAllProjects(db.pool);
    await db.pool.query(
      `INSERT INTO agents (id, space_id, owner_user_id, name, status, agent_kind, visibility, created_at, updated_at)
       VALUES ('upload-agent', 'upload-space', NULL, 'Agent', 'active', 'standard', 'space_shared', now(), now())`,
    );
    await db.pool.query(
      `INSERT INTO agent_versions (id, agent_id, space_id, version_label, system_prompt, context_policy_json, memory_policy_json, capabilities_json, tool_permissions_json, created_at)
       VALUES ('upload-agent-version', 'upload-agent', 'upload-space', 'v1', 'x', '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, '{}'::jsonb, now())`,
    );

    async function pairAndRegister(name: string): Promise<{ hostId: string; token: string }> {
      const issue = await app!.inject({
        method: "POST",
        url: "/api/v1/hosts/pairing-codes",
        headers: { cookie: authCookie(OWNER_TOKEN) },
        payload: { name },
      });
      const register = await app!.inject({
        method: "POST",
        url: "/api/v1/hosts/register",
        payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO },
      });
      const body = register.json();
      return { hostId: body.host_id as string, token: body.token as string };
    }

    const hostA = await pairAndRegister("Upload Host A");
    const hostB = await pairAndRegister("Upload Host B");
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/me/workspaces",
      headers: { authorization: `Bearer ${hostA.token}`, 'idempotency-key': randomUUID() },
      payload: { project_id: "upload-project", name: "mapping" },
    });
    const locationId = created.json().data.id as string;
    await ensureDefaultRuntimeProfile(db.pool, {
      agent: "upload-agent",
      space: "upload-space",
      runtimeKey: "claude_code",
      executionHostId: hostA.hostId,
      workspaceLocationId: locationId,
      workspaceMode: "location",
      runtimeInstallation: "managed:1.0.0",
      now,
    });
    const runId = "upload-run-1";
    await db.pool.query(
      `INSERT INTO runs (id, space_id, agent_id, agent_version_id, run_type, trigger_origin, status, mode, workspace_location_id, owner_user_id, created_at, updated_at, execution_kind, runtime_profile_id, runtime_profile_selection_source, runtime_key, runtime_profile_snapshot_json)
       VALUES ($1, 'upload-space', 'upload-agent', 'upload-agent-version', 'agent', 'manual', 'succeeded', 'live', $2, $3, $4, $4, 'agent', (SELECT p.id FROM agent_runtime_profiles p WHERE p.space_id = 'upload-space' AND p.agent_id = 'upload-agent' AND p.is_default = TRUE), 'default', (SELECT p.runtime_key FROM agent_runtime_profiles p WHERE p.space_id = 'upload-space' AND p.agent_id = 'upload-agent' AND p.is_default = TRUE), (SELECT jsonb_build_object('id', p.id, 'runtime_key', p.runtime_key, 'backend_mode', p.backend_mode, 'model_provider_id', p.model_provider_id, 'model_name', p.model_name, 'runtime_config_json', p.runtime_config_json, 'runtime_policy_json', p.runtime_policy_json) FROM agent_runtime_profiles p WHERE p.space_id = 'upload-space' AND p.agent_id = 'upload-agent' AND p.is_default = TRUE))`,
      [runId, locationId, OWNER, now],
    );
    const launchId = "upload-launch-1";
    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, started_at, created_at, updated_at)
       VALUES ('upload-attempt-1', 'upload-space', $1, 1, 'running', $2, $3, $3, $3)`,
      [runId, launchId, now],
    );

    const diffFromB = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      headers: { authorization: `Bearer ${hostB.token}` },
      payload: { launch_id: launchId, diff: "diff --git a/x b/x\n" },
    });
    expect(diffFromB.statusCode).toBe(404);

    const diffFromA = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { launch_id: launchId, diff: "diff --git a/x b/x\n+hello\n" },
    });
    expect(diffFromA.statusCode).toBe(201);
    expect(diffFromA.json().artifact_id).toBeTruthy();

    // A later attempt of the same Run, whose diff could not be read, still
    // reports where the checkout stands. Its own launch nonce, because one
    // launch is one delivery: a second diff upload under the first nonce is
    // answered as a replay of the first.
    const launchId2 = "upload-launch-2";
    await db.pool.query(
      `INSERT INTO run_attempts (id, space_id, run_id, attempt_number, status, launch_id, started_at, created_at, updated_at)
       VALUES ('upload-attempt-2', 'upload-space', $1, 2, 'running', $2, $3, $3, $3)`,
      [runId, launchId2, now],
    );
    const gitAfterOnly = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { launch_id: launchId2, diff: null, git_after: { branch: "main", head: "abc123" } },
    });
    expect(gitAfterOnly.statusCode, gitAfterOnly.body).toBe(201);
    expect(gitAfterOnly.json().artifact_id).toBeNull();
    const workspaceAfter = await db.pool.query<{ workspace_after: unknown }>(
      `SELECT output_json->'workspace_after' AS workspace_after FROM runs WHERE id = $1`,
      [runId],
    );
    expect(workspaceAfter.rows[0]!.workspace_after).toMatchObject({ branch: "main", head: "abc123" });
    const empty = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { launch_id: launchId2, diff: null },
    });
    expect(empty.statusCode).toBe(422);

    const outputsFromA = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/outputs`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { launch_id: launchId2, files: [{ name: "report.md", content: "# done" }] },
    });
    expect(outputsFromA.statusCode).toBe(201);
    expect(outputsFromA.json().artifact_ids).toHaveLength(1);

    // An upload naming an attempt the Run has moved past is refused.
    const staleLaunch = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { launch_id: launchId, diff: "diff --git a/x b/x\n" },
    });
    expect(staleLaunch.statusCode).toBe(409);
    expect(staleLaunch.json().code).toBe("attempt_superseded");
    const withoutLaunch = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/outputs`,
      headers: { authorization: `Bearer ${hostA.token}` },
      payload: { files: [] },
    });
    expect(withoutLaunch.statusCode).toBe(422);

    const noAuth = await app.inject({
      method: "POST",
      url: `/api/v1/hosts/me/runs/${runId}/diff`,
      payload: { diff: "diff --git a/x b/x\n" },
    });
    expect(noAuth.statusCode).toBe(401);

    // After 0034 a Host whose recorded daemon predates the floor is refused
    // before anything is stored: a recovery replay already in flight across
    // the upgrade sends no new hello, so the upload itself is checked. 403 is
    // transient to every released daemon, so the copy stays for the update.
    await db.pool.query("UPDATE hosts SET daemon_version = $2 WHERE id = $1", [hostA.hostId, "0.4.10+local-30926864448c"]);
    const artifactsBefore = (await db.pool.query("SELECT count(*)::int AS n FROM artifacts WHERE run_id = $1", [runId])).rows[0].n;
    for (const [path, payload] of [
      ["outputs", { launch_id: launchId2, files: [{ name: "late.md", content: "# replayed" }] }],
      ["diff", { launch_id: launchId2, diff: "diff --git a/y b/y\n+late\n" }],
    ] as const) {
      const outdated = await app.inject({
        method: "POST",
        url: `/api/v1/hosts/me/runs/${runId}/${path}`,
        headers: { authorization: `Bearer ${hostA.token}` },
        payload,
      });
      expect(outdated.statusCode, outdated.body).toBe(403);
      expect(outdated.json().code).toBe("daemon_outdated");
    }
    expect((await db.pool.query("SELECT count(*)::int AS n FROM artifacts WHERE run_id = $1", [runId])).rows[0].n).toBe(artifactsBefore);
  });

  it("authenticates a real WebSocket hello and records a heartbeat", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "WS Box" },
    });
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();

    // A fresh control plane has not seen the old page. The authenticated
    // reporting Host retains it across the previous socket's loss.
    const revoked = { grant: randomUUID(), task: randomUUID() };
    const socket = hostSocket(token);
    const stopped = new Promise<Record<string, unknown>>((resolve, reject) => {
      const deadline = AbortSignal.timeout(5000);
      deadline.addEventListener("abort", () => reject(new Error("timed out reconciling retained browser binding")), { once: true });
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data));
        if (frame.type !== "browser_request") return;
        socket.send(JSON.stringify({ type: "browser_reply", request_id: frame.request_id, reply: { status: "released" } }));
        resolve(frame.request);
      }, { signal: deadline });
    });
    const helloAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, browser_bindings: [revoked] }));
      });
      socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), { once: true });
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for hello_ack")), 5000);
    });
    expect(helloAck).toMatchObject({ type: "hello_ack", host_id: hostId });
    expect(await stopped).toEqual({ kind: "stop", host: hostId, ...revoked });
    // The daemon asks each runtime for its options exactly as the adapter
    // spec launches it, so the spec is the only place a runtime is added.
    const probes = helloAck.runtime_probes as Array<{ runtime_key: string; runtime: string | null; argv: string[]; login: unknown }>;
    expect(probes.every((probe) => typeof probe.runtime_key === "string" && probe.runtime_key.length > 0)).toBe(true);
    expect(probes.some((probe) => "adapter_type" in probe)).toBe(false);
    expect(probes.map((probe) => probe.runtime).sort()).toEqual(["claude", "codex", "opencode"]);
    expect(probes.find((probe) => probe.runtime === "opencode")).toMatchObject({
      runtime_key: "opencode",
      argv: ["opencode", "acp"],
      login: { command: ["opencode", "auth", "login"] },
      state: { home_subdir: ".local/share/opencode", credential_file: "auth.json" },
      // A paired Host installs what the ACP registry publishes, never the
      // Server's release pin. The registry refresh has not run here, so it is
      // told there is nothing to install rather than handed the pin.
      distribution: null,
      version: null,
    });
    expect(probes.find((probe) => probe.runtime === "codex")?.argv).toEqual(["codex-acp"]);

    // The heartbeat is stored as `runtimes`, `versions`, and `installations`.
    // Do not project another layout into that shape.
    socket.send(JSON.stringify({
      type: "heartbeat", ...HELLO_INFO,
      capabilities_json: {
        runtimes: ["claude", "git"],
        versions: { claude: "2.1.0", git: "git version 2.44" },
        installations: {
          claude_code: [{
            id: "own", version: "2.1.0", logged_in: true,
            runtime_version: "2.1.0",
            options: { config_options: [{
              id: "model", name: "Model", description: null, category: "model", type: "select",
              current_value: "sonnet",
              options: [{ value: "sonnet", name: "Sonnet", description: null, group: null }],
            }] },
          }],
        },
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    const afterHello = await app.inject({
      method: "GET",
      url: "/api/v1/hosts",
      headers: { cookie: authCookie(OWNER_TOKEN) },
    });
    const stored = (afterHello.json().items as Array<{ id: string; capabilities_json: Record<string, unknown> }>).find((h) => h.id === hostId)!.capabilities_json;
    expect(stored).toEqual({
      runtimes: ["claude", "git"],
      versions: { claude: "2.1.0", git: "git version 2.44" },
      installations: {
        claude_code: [{
          id: "own", version: "2.1.0", logged_in: true,
          runtime_version: "2.1.0",
          health_check_protocol: null,
          // The version this copy could be rolled back to, carried through
          // normalization — the host card's rollback button reads it, and a
          // field dropped here is a field the product never sees. Null for the
          // machine's own copy, which the daemon never upgrades.
          rollback_version: null,
          // Whether this runtime has a subscription to read at all, stated by
          // the control plane so the host card does not keep a second copy of
          // that list in step.
          reports_subscription_quota: true,
            options: {
              config_options: [{
                id: "model", name: "Model", description: null, category: "model", type: "select",
                current_value: "sonnet",
                options: [{ value: "sonnet", name: "Sonnet", description: null, group: null }],
              }],
              auth_methods: [],
              cli_login_available: false,
              session_available: null,
              prompt_capabilities: null,
            },
        }],
      },
    });
    const onlineHost = (afterHello.json().items as Array<{ id: string; status: string }>).find((h) => h.id === hostId);
    expect(onlineHost?.status).toBe("online");

    const heartbeatAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), { once: true });
      socket.send(JSON.stringify({ type: "heartbeat", ...HELLO_INFO }));
      setTimeout(() => reject(new Error("timed out waiting for heartbeat_ack")), 5000);
    });
    expect(heartbeatAck).toMatchObject({ type: "heartbeat_ack" });
    expect(heartbeatAck.runtime_probes).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtime_key: "opencode" }),
    ]));

    const runId = randomUUID(), launchId = randomUUID();
    const report = {
      id: randomUUID(), generation: 1, branch: "rainver/workspace-fixture",
      start_commit: "a".repeat(40), target_ref: "refs/heads/dev", launch_sequence: 7,
    };
    const completion = sharedHostConnectionRegistry.dispatchLaunch(hostId, runId, { argv: ["fixture"] },
      undefined, undefined, undefined, null, launchId);
    socket.send(JSON.stringify({
      type: "complete", run_id: runId, launch_id: launchId, exit_code: 0, timed_out: false, error: null,
      execution_workspace: report,
      execution_workspace_reports: [{ ...report, id: randomUUID(), workspace_location_id: randomUUID() }],
    }));
    await expect(completion).resolves.toMatchObject({
      execution_workspace: report,
      execution_workspace_reports: [expect.objectContaining({ launch_sequence: 7 })],
    });

    const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve()));
    socket.close();
    await closed;

    // The client's own "close" event fires independently of the server
    // finishing its close handler's `markOffline` write — poll briefly
    // rather than assuming synchronization the WebSocket protocol doesn't
    // provide. Server-side close handling marks the host offline well
    // before the heartbeat-staleness window would.
    let offlineStatus: string | undefined;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const afterClose = await app.inject({
        method: "GET",
        url: "/api/v1/hosts",
        headers: { cookie: authCookie(OWNER_TOKEN) },
      });
      offlineStatus = (afterClose.json().items as Array<{ id: string; status: string }>).find((h) => h.id === hostId)?.status;
      if (offlineStatus === "offline") break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(offlineStatus).toBe("offline");
  });

  it("tells the built-in Server Host's daemon to install the release-pinned OpenCode", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const hosts = new PgHostRepository(db.pool);
    const serverHostId = await hosts.ensureServerHostId();
    const token = await hosts.rotateBuiltinHostToken(serverHostId);

    const socket = hostSocket(token);
    const helloAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, environment_kind: "server" }));
      });
      socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))));
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for hello_ack")), 5000);
    });
    expect(helloAck).toMatchObject({ type: "hello_ack", host_id: serverHostId });

    // Which copy a machine installs is resolved once, in the probe, by the
    // host's kind: this daemon is the Server Runtime, so it is told the
    // version this Rainver release pins (ADR 0022, Phase 2 §1).
    const probes = helloAck.runtime_probes as Array<Record<string, unknown>>;
    expect(probes.find((probe) => probe.runtime_key === "opencode")).toMatchObject({
      version: SERVER_OPENCODE_RELEASE.version,
      distribution: SERVER_OPENCODE_RELEASE.distribution,
    });

    // The same answer on every refresh, not only at hello.
    const heartbeatAck = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))), { once: true });
      socket.send(JSON.stringify({ type: "heartbeat", ...HELLO_INFO, environment_kind: "server" }));
      setTimeout(() => reject(new Error("timed out waiting for heartbeat_ack")), 5000);
    });
    expect(heartbeatAck.runtime_probes).toEqual(expect.arrayContaining([
      expect.objectContaining({ runtime_key: "opencode", version: SERVER_OPENCODE_RELEASE.version }),
    ]));

    const closed = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve()));
    socket.close();
    await closed;
  });

  it("closes an already-connected daemon's live WebSocket immediately on revoke, instead of only blocking its next reconnect", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Revoke While Connected" },
    });
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();

    const socket = hostSocket(token);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, platform: "linux", arch: "x64" }));
      });
      socket.addEventListener("message", (event) => {
        const frame = JSON.parse(String(event.data));
        if (frame.type === "hello_ack") resolve();
      });
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for hello_ack")), 5000);
    });

    const closed = new Promise<number>((resolve) => socket.addEventListener("close", (event) => resolve(event.code)));
    __setAuthIdentityForTests({ spaceId: SPACE, userId: OWNER });
    const revoke = await commands!.submit(app, { method: "POST", url: `/api/v1/hosts/${hostId}/revoke` });
    expect(revoke.statusCode).toBe(200);

    const closeCode = await Promise.race([
      closed,
      new Promise<number>((_, reject) => setTimeout(() => reject(new Error("socket was not closed by revoke")), 5000)),
    ]);
    expect(closeCode).toBe(1008);
  });

  it("does not register a daemon whose socket closed while its hello was still authenticating", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Gone Mid-Hello" },
    });
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();

    // The hello's authenticate is held until the test lets it go; the
    // upgrade's own authenticate (before the socket opens) is not.
    let holdHello = false;
    let releaseHello: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { releaseHello = resolve; });
    let heartbeatsRecorded = 0;
    class HeldHostRepository extends PgHostRepository {
      override async authenticate(bearer: string) {
        if (holdHello) await held;
        return super.authenticate(bearer);
      }
      override async recordHeartbeat(id: string, info: Parameters<PgHostRepository["recordHeartbeat"]>[1]) {
        heartbeatsRecorded += 1;
        return super.recordHeartbeat(id, info);
      }
    }
    __setHostRepositoryForTests(new HeldHostRepository(db.pool));

    const socket = hostSocket(token);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => {
        holdHello = true;
        socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, platform: "linux", arch: "x64" }));
        socket.close();
      });
      socket.addEventListener("close", () => resolve());
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for the socket to close")), 5000);
    });
    releaseHello();
    // The client's close event means the server has answered its close frame,
    // so the server socket is past OPEN whether or not its own close event has
    // run yet; the hello finishes authenticating and writes nothing.
    await new Promise((resolve) => setImmediate(resolve));

    expect(heartbeatsRecorded).toBe(0);
    expect(sharedHostConnectionRegistry.isOnline(hostId)).toBe(false);
    const row = await db.pool.query<{ status: string }>(`SELECT status FROM hosts WHERE id = $1`, [hostId]);
    expect(row.rows[0]?.status).not.toBe("online");
  });

  it("rejects a WebSocket upgrade without a host bearer, a heartbeat before hello, and a mismatched hello token", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "WS Auth Box" },
    });
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();

    // The *answer*, not merely "it did not open": an `error`-or-`close` assertion
    // is satisfied by a crash, a refused connection, or the server being gone,
    // so it could not tell a refusal from an outage. The upgrade must be
    // answered 401.
    const unauthenticated = await app!.inject({
      method: "GET",
      url: "/internal/hosts/ws",
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": Buffer.from("0123456789abcdef").toString("base64"),
      },
    });
    expect(unauthenticated.statusCode).toBe(401);

    const socket = hostSocket(token);
    const beforeHello = await new Promise<{ frame: Record<string, unknown>; code: number }>((resolve, reject) => {
      let frame: Record<string, unknown> | undefined;
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "heartbeat", ...HELLO_INFO })));
      socket.addEventListener("message", (event) => {
        frame = JSON.parse(String(event.data));
      });
      socket.addEventListener("close", (event) => resolve({ frame: frame ?? {}, code: event.code }));
      setTimeout(() => reject(new Error("timed out waiting for close")), 5000);
    });
    expect(beforeHello.frame).toMatchObject({ type: "error", detail: "not_authenticated" });
    expect(beforeHello.code).toBe(1008);

    const mismatch = hostSocket(token);
    const rejection = await new Promise<{ frame: Record<string, unknown>; code: number }>((resolve, reject) => {
      let frame: Record<string, unknown> | undefined;
      mismatch.addEventListener("open", () => mismatch.send(JSON.stringify({ type: "hello", token: "not-a-real-token", ...HELLO_INFO })));
      mismatch.addEventListener("message", (event) => {
        frame = JSON.parse(String(event.data));
      });
      mismatch.addEventListener("close", (event) => resolve({ frame: frame ?? {}, code: event.code }));
      setTimeout(() => reject(new Error("timed out waiting for close")), 5000);
    });
    expect(rejection.frame).toMatchObject({ type: "error", detail: "invalid_token" });
    expect(rejection.code).toBe(1008);
  });

  /**
   * The daemon from before migration 0034 replays its kept delivery copies at
   * each `hello_ack`, by rules that may remove a copy the server never
   * confirmed. Its reconnect after the upgrade must end at the refusal: no
   * acknowledgement reaches it, whatever build id it reports.
   */
  it("never acknowledges a reconnecting daemon from before 0034's recovery rules", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Pre-0034 Daemon Host" },
    });
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO },
    });
    const { token } = register.json();
    // The forms `daemonVersion()` reports: the release, and a build within the 32-character column.
    for (const daemonVersion of ["0.4.10", "0.4.10+local-30926864448c"]) {
      const socket = hostSocket(token);
      const outcome = await new Promise<{ frames: Array<Record<string, unknown>>; code: number; reason: string }>((resolve, reject) => {
        const frames: Array<Record<string, unknown>> = [];
        socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, daemon_version: daemonVersion })));
        socket.addEventListener("message", (event) => frames.push(JSON.parse(String(event.data))));
        socket.addEventListener("close", (event) => resolve({ frames, code: event.code, reason: event.reason }));
        setTimeout(() => reject(new Error("timed out waiting for the outdated-daemon close")), 5000);
      });
      expect(outcome.frames.map((frame) => frame.type), daemonVersion).not.toContain("hello_ack");
      expect(outcome.code).toBe(1008);
      expect(outcome.reason).toBe("daemon_outdated");
    }
  });

  /**
   * A hello below `MIN_HOST_DAEMON_VERSION` is refused, and the host stays
   * offline with the version it reported. Do not admit it. An older daemon
   * answers none of the Task-merge frames and would launch a resolution Run
   * as an ordinary Task Run.
   */
  it("refuses a hello from a daemon below the minimum version and leaves the host offline", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Lagging Daemon Host" },
    });
    const { host_id: hostId, pairing_code: pairingCode } = issue.json();
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: pairingCode, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();

    const socket = hostSocket(token);
    const rejection = await new Promise<{ frame: Record<string, unknown>; code: number }>((resolve, reject) => {
      let frame: Record<string, unknown> | undefined;
      socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO, daemon_version: "0.1.0" }));
      });
      socket.addEventListener("message", (event) => {
        frame = JSON.parse(String(event.data));
      });
      socket.addEventListener("close", (event) => resolve({ frame: frame ?? {}, code: event.code }));
      setTimeout(() => reject(new Error("timed out waiting for the outdated-daemon rejection")), 5000);
    });
    expect(rejection.frame.type).toBe("error");
    expect(String(rejection.frame.detail)).toContain("daemon_outdated");
    expect(String(rejection.frame.detail)).toContain(MIN_HOST_DAEMON_VERSION);
    expect(rejection.code).toBe(1008);

    const listed = await app.inject({
      method: "GET",
      url: "/api/v1/hosts",
      headers: { cookie: authCookie(OWNER_TOKEN) },
    });
    const host = (listed.json().items as Array<Record<string, unknown>>).find((item) => item.id === hostId);
    expect(host).toMatchObject({ status: "offline", daemon_version: "0.1.0" });

    // A daemon at the floor is admitted on the same host, so the gate is the
    // version and not the host.
    const current = hostSocket(token);
    const ack = await new Promise<Record<string, unknown>>((resolve, reject) => {
      current.addEventListener("open", () => current.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO })));
      current.addEventListener("message", (event) => resolve(JSON.parse(String(event.data))));
      current.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for hello_ack")), 5000);
    });
    expect(ack).toMatchObject({ type: "hello_ack", host_id: hostId });
    const closed = new Promise<void>((resolve) => current.addEventListener("close", () => resolve()));
    current.close();
    await closed;
  });

  it("rejects a second WebSocket hello instead of switching the connection identity", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "Single Hello Host" },
    });
    const register = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/register",
      payload: { pairing_code: issue.json().pairing_code, ...HELLO_INFO, platform: "linux", arch: "x64" },
    });
    const { token } = register.json();
    const socket = hostSocket(token);
    const rejection = await new Promise<{ frame: Record<string, unknown>; code: number }>((resolve, reject) => {
      let frame: Record<string, unknown> | undefined;
      let helloAcked = false;
      socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO })));
      socket.addEventListener("message", (event) => {
        const next = JSON.parse(String(event.data)) as Record<string, unknown>;
        if (next.type === "hello_ack" && !helloAcked) {
          helloAcked = true;
          socket.send(JSON.stringify({ type: "hello", token, ...HELLO_INFO }));
          return;
        }
        frame = next;
      });
      socket.addEventListener("close", (event) => resolve({ frame: frame ?? {}, code: event.code }));
      socket.addEventListener("error", (event) => reject(event));
      setTimeout(() => reject(new Error("timed out waiting for duplicate hello rejection")), 5000);
    });
    expect(rejection.frame).toMatchObject({ type: "error", detail: "hello_already_processed" });
    expect(rejection.code).toBe(1008);
  });

  it("rejects a WebSocket hello presenting a raw (unexchanged) pairing code as the token", async (ctx) => {
    if (!db.available || !app) return ctx.skip();
    __setAuthRepositoryForTests(stubAuth());
    const issue = await app.inject({
      method: "POST",
      url: "/api/v1/hosts/pairing-codes",
      headers: { cookie: authCookie(OWNER_TOKEN) },
      payload: { name: "WS Pairing Only" },
    });
    const { pairing_code: pairingCode } = issue.json();

    const socket = hostSocket(pairingCode);
    const failed = await new Promise<boolean>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(false));
      socket.addEventListener("error", () => resolve(true));
      socket.addEventListener("close", () => resolve(true));
      setTimeout(() => reject(new Error("timed out waiting for pairing-code upgrade to fail")), 5000);
    });
    expect(failed).toBe(true);
  });
});

it("answers vendor releases from memory, refreshing in the background and keeping the last good one", async () => {
  type Fetch = typeof import("../src/modules/sources/outboundUrlSafety.js").fetchGuarded;
  const answer = (version: string) => ({ ok: true, truncated: false, bytes: new TextEncoder().encode(`{"version":"${version}"}`) }) as Awaited<ReturnType<Fetch>>;
  let release!: (value: Awaited<ReturnType<Fetch>>) => void;
  const fetchMetadata = vi.fn<Fetch>(() => new Promise((resolve) => { release = resolve; }));
  const releases = new OwnCliReleases(fetchMetadata);
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    // The first reader is not held up by the network: it gets "unknown" now.
    expect(releases.peek("claude_code")).toBeNull();
    expect(releases.peek("claude_code")).toBeNull();
    expect(fetchMetadata).toHaveBeenCalledTimes(1);
    const initial = releases.initial("claude_code");
    release(answer("1.10.0"));
    await expect(initial).resolves.toBe("1.10.0");
    await vi.waitFor(() => expect(releases.peek("claude_code")).toBe("1.10.0"));
    expect(fetchMetadata).toHaveBeenCalledTimes(1);
    // Stale: answered at once from memory while one lookup runs; an offline
    // registry keeps the last good version.
    vi.setSystemTime(Date.now() + 16 * 60_000);
    fetchMetadata.mockRejectedValueOnce(new Error("offline"));
    expect(releases.peek("claude_code")).toBe("1.10.0");
    await vi.waitFor(() => expect(fetchMetadata).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setImmediate(resolve));
    expect(releases.peek("claude_code")).toBe("1.10.0");
    expect(fetchMetadata).toHaveBeenCalledTimes(2);
    expect(releases.peek("unsupported")).toBeNull();
    expect(fetchMetadata).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
