import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "../src/config.js";
import { resolveProviderCommandStore } from "../src/modules/providers/commands/store.js";
import {
  __setManagedSubscriptionFetchForTests,
  __setManagedSubscriptionOAuthForTests,
  __setManagedSubscriptionRefreshClockForTests,
  loginManagedSubscription,
  refreshManagedSubscriptionQuota,
  resolveManagedSubscriptionCredential,
} from "../src/modules/providers/subscriptionOAuth.js";
import { __setProviderHttpClientForTests, completeProviderText } from "../src/modules/providers/invocation/invocation.js";
import { openAiChatResponse } from "./support/piAiHttp.js";
import { getDbPool } from "../src/db/pool.js";
import type { ManagedOAuthCredential } from "../src/modules/providers/managedOAuth.js";
import { providersModule } from "../src/modules/providers/index.js";
import { resolveProvidersDbPort } from "../src/modules/providers/dbReader.js";
import { disconnectManagedSubscriptionIn } from "../src/modules/providers/subscriptionOAuth.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { loadConfig } from "../src/config.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { useTestDatabase } from "./support/testDatabase.js";

const SPACE = "7b000000-0000-4000-8000-000000000001";
const OWNER = "7b000000-0000-4000-8000-000000000002";
const OTHER = "7b000000-0000-4000-8000-000000000003";

let rainverHome: string | undefined;

const db = useTestDatabase(import.meta.filename, { max: 5 });

beforeAll(async () => {
  if (!db.available) return;
  rainverHome = await mkdtemp(join(tmpdir(), "rainver-managed-subscription-"));
  await db.pool.query(
    `INSERT INTO spaces (id,name,type,created_at,updated_at)
     VALUES ($1,'Managed subscription','personal',now(),now())`,
    [SPACE],
  );
  await db.pool.query(
    `INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source)
     VALUES ($1,'Owner','active',now(),now(), 'managed-owner@test.invalid', 'system'),($2,'Other','active',now(),now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [OWNER, OTHER],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
     VALUES ($1,$2,$3,'owner','active',now(),now()),
            ($4,$2,$5,'member','active',now(),now())`,
    [randomUUID(), SPACE, OWNER, randomUUID(), OTHER],
  );
});

afterAll(async () => {
  __setManagedSubscriptionOAuthForTests(null);
  __setManagedSubscriptionFetchForTests(null);
  if (rainverHome) await rm(rainverHome, { recursive: true, force: true });
});

describe("provider command responses", () => {
  it("answers create and update with the key and ownership state the list shows", async () => {
    if (!db.available || !rainverHome) return;
    const store = resolveProviderCommandStore({ databaseUrl: db.connectionUri, rainverHome } as ServerConfig);
    const created = await store.createProvider(SPACE, OWNER, {
      name: "Keyed provider",
      provider_type: "openai",
      base_url: "https://api.openai.com/v1",
      api_key: "sk-test-key",
    }) as Record<string, unknown>;
    expect(created).toMatchObject({ has_api_key: true, manageable: true });

    const renamed = await store.updateProvider(SPACE, OWNER, String(created.id), { name: "Renamed" }) as Record<string, unknown>;
    expect(renamed).toMatchObject({ name: "Renamed", has_api_key: true, manageable: true });
    expect(renamed.grant_id).toBeTruthy();
  });
});

describe("managed subscription OAuth persistence", () => {
  it("keeps Codex tokens encrypted, owner-bound, and refreshes once under a row lock", async () => {
    if (!db.available || !rainverHome) return;
    let refreshes = 0;
    __setManagedSubscriptionOAuthForTests(async () => ({
      async login() {
        return {
          type: "oauth",
          access: "codex-login-access-secret",
          refresh: "codex-login-refresh-secret",
          expires: Date.now() - 1,
          accountId: "chatgpt-account-1",
        };
      },
      async refresh(credential) {
        refreshes += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return {
          ...credential,
          access: "codex-refreshed-access-secret",
          refresh: "codex-refreshed-refresh-secret",
          expires: Date.now() + 3_600_000,
        };
      },
    }));
    __setManagedSubscriptionFetchForTests(async () => new Response(JSON.stringify({
      rate_limit: {
        primary_window: { used_percent: 12, limit_window_seconds: 18_000 },
        secondary_window: { used_percent: 34, limit_window_seconds: 604_800 },
      },
    }), { status: 200 }));

    const config = {
      databaseUrl: db.connectionUri,
      rainverHome,
      instanceAdminEmail: "managed-owner@test.invalid",
    } as ServerConfig;
    const provider = await loginManagedSubscription(
      config,
      "openai_codex",
      SPACE,
      OWNER,
      { signal: new AbortController().signal, notify() {}, async prompt() { return "device_code"; } },
    );
    expect(provider).toMatchObject({
      provider_type: "openai_codex",
      has_api_key: false,
      has_subscription: true,
      subscription_type: "openai_codex",
    });

    const stored = await db.pool.query<{ secret_ref: string; credential_type: string }>(
      `SELECT c.secret_ref,c.credential_type
         FROM credentials c JOIN model_providers p ON p.credential_id=c.id
        WHERE p.id=$1`,
      [provider.id],
    );
    expect(stored.rows[0]?.credential_type).toBe("subscription_oauth");
    expect(stored.rows[0]?.secret_ref).toMatch(/^model_provider_oauth:v1:/);
    expect(stored.rows[0]?.secret_ref).not.toContain("codex-login-access-secret");
    const poolMembers = await db.pool.query(
      `SELECT id FROM model_provider_credentials WHERE provider_id=$1`,
      [provider.id],
    );
    expect(poolMembers.rowCount).toBe(0);

    const store = resolveProviderCommandStore(config);
    const renamed = await store.updateProvider(SPACE, OWNER, String(provider.id), {
      name: "Renamed Codex subscription",
    }) as Record<string, unknown>;
    expect(renamed.name).toBe("Renamed Codex subscription");
    await expect(store.listPool(SPACE, String(provider.id)))
      .rejects.toThrow(/do not support credential pools/i);
    await expect(store.getInvocationTarget(SPACE, String(provider.id), OTHER))
      .rejects.toMatchObject({ statusCode: 403 });

    let unauthorizedProbeCalls = 0;
    __setManagedSubscriptionFetchForTests(async () => {
      unauthorizedProbeCalls += 1;
      return new Response("{}", { status: 200 });
    });
    await expect(refreshManagedSubscriptionQuota(config, SPACE, OTHER, String(provider.id)))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(unauthorizedProbeCalls).toBe(0);

    const [first, second] = await Promise.all([
      store.getInvocationTarget(SPACE, String(provider.id), OWNER),
      store.getInvocationTarget(SPACE, String(provider.id), OWNER),
    ]);
    expect(refreshes).toBe(1);
    expect(first.candidates[0]).toMatchObject({
      api_key: "codex-refreshed-access-secret",
      credential_kind: "subscription_oauth",
    });
    expect(second.candidates[0]?.api_key).toBe("codex-refreshed-access-secret");
  });
});

const ADMIN_EMAIL = "managed-owner@test.invalid";
const interaction = { signal: new AbortController().signal, notify() {}, async prompt() { return "device_code"; } };

/**
 * A local stand-in for a vendor that rotates refresh tokens: a refresh spends
 * the token it is given (a second use is refused, as reuse detection would)
 * and issues a new one. No real account or network is involved.
 */
function rotatingVendor(options: { duringRefresh?: () => Promise<void>; failAfterRotation?: boolean } = {}) {
  const valid = new Set<string>(["rotating-refresh-0"]);
  const sent: string[] = [];
  let issued = 0;
  return {
    valid, sent,
    flow: {
      async login(): Promise<ManagedOAuthCredential> {
        return { type: "oauth", access: "rotating-access-0", refresh: "rotating-refresh-0", expires: Date.now() - 1, accountId: "acct" };
      },
      async refresh(credential: ManagedOAuthCredential): Promise<ManagedOAuthCredential> {
        sent.push(credential.refresh);
        if (!valid.has(credential.refresh)) throw new Error("OpenAI Codex token refresh failed (400): invalid_grant");
        valid.delete(credential.refresh);
        issued += 1;
        valid.add(`rotating-refresh-${issued}`);
        await options.duringRefresh?.();
        if (options.failAfterRotation) throw new Error("OpenAI Codex token refresh error: socket hang up");
        return { ...credential, access: `rotating-access-${issued}`, refresh: `rotating-refresh-${issued}`, expires: Date.now() + 3_600_000 };
      },
    },
  };
}
const adminConfig = () => ({ databaseUrl: db.connectionUri, rainverHome, instanceAdminEmail: ADMIN_EMAIL } as ServerConfig);
async function connect(vendor: ReturnType<typeof rotatingVendor>) {
  __setManagedSubscriptionOAuthForTests(async () => vendor.flow);
  __setManagedSubscriptionFetchForTests(async () => new Response("{}", { status: 500 }));
  return loginManagedSubscription(adminConfig(), "openai_codex", SPACE, OWNER, interaction);
}
const refreshState = async (providerId: string) => (await db.pool.query<{ state: Record<string, unknown> | null; secret_ref: string }>(
  `SELECT c.metadata_json->'oauth_refresh' AS state,c.secret_ref FROM credentials c JOIN model_providers p ON p.credential_id=c.id WHERE p.id=$1`, [providerId])).rows[0]!;

describe("managed subscription OAuth refresh is a once-only credential step", () => {
  afterEach(() => __setManagedSubscriptionRefreshClockForTests(null));

  it("calls the vendor outside every transaction and leaves no token in the refresh record", async () => {
    if (!db.available || !rainverHome) return;
    let locksDuringCall = -1;
    let rowFreeDuringCall = false;
    const vendor = rotatingVendor({
      async duringRefresh() {
        locksDuringCall = Number((await db.pool.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
          WHERE c.relname='credentials' AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND l.pid<>pg_backend_pid()`)).rows[0].n);
        const probe = await db.pool.connect();
        try {
          await probe.query("BEGIN");
          rowFreeDuringCall = (await probe.query(`SELECT 1 FROM credentials WHERE credential_type='subscription_oauth' FOR UPDATE NOWAIT`)).rowCount! > 0;
          const state = (await probe.query(`SELECT metadata_json->'oauth_refresh' AS s, metadata_json::text AS t FROM credentials WHERE credential_type='subscription_oauth'`)).rows[0];
          expect(state.s).toMatchObject({ state: "in_flight", from: expect.stringMatching(/^hmac-sha256:/) });
          expect(state.t).not.toContain("rotating-refresh-0");
          await probe.query("ROLLBACK");
        } finally { probe.release(); }
      },
    });
    const provider = await connect(vendor);
    const resolved = await resolveManagedSubscriptionCredential(adminConfig(), getDbPool(db.connectionUri), SPACE, String(provider.id), OWNER);
    expect(resolved.credential.refresh).toBe("rotating-refresh-1");
    expect(locksDuringCall).toBe(0);
    expect(rowFreeDuringCall).toBe(true);
    expect((await refreshState(String(provider.id))).state).toBeNull();
    expect(vendor.sent).toEqual(["rotating-refresh-0"]);
  });

  it("never re-sends a spent token after a real database disconnect between rotation and the local commit", async () => {
    if (!db.available || !rainverHome) return;
    const holder = await db.pool.connect();
    let killer: Promise<void> | undefined;
    const vendor = rotatingVendor({
      async duringRefresh() {
        // Hold the row so the settle transaction waits on it, then terminate that backend.
        await holder.query("BEGIN");
        await holder.query(`SELECT 1 FROM credentials WHERE credential_type='subscription_oauth' FOR UPDATE`);
        killer = (async () => {
          for (let i = 0; i < 200; i += 1) {
            const waiting = (await db.pool.query(`SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%oauth_refresh%'`)).rows;
            if (waiting.length) { for (const w of waiting) await db.pool.query("SELECT pg_terminate_backend($1)", [w.pid]); return; }
            await new Promise((resolve) => setTimeout(resolve, 25));
          }
          throw new Error("settle never waited");
        })();
      },
    });
    const provider = await connect(vendor);
    const pool = getDbPool(db.connectionUri);
    try {
      await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER)).rejects.toThrow();
      await killer;
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    // The vendor rotated; the local commit never happened. The intent survives.
    expect(vendor.valid.has("rotating-refresh-0")).toBe(false);
    expect((await refreshState(String(provider.id))).state).toMatchObject({ state: "in_flight" });
    // Once its lease ran out the outcome is unknown: refused, never re-sent (concurrent waiting is the first suite's case).
    __setManagedSubscriptionRefreshClockForTests(() => Date.now() + 120_000);
    await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER))
      .rejects.toMatchObject({ code: "subscription_reconnect_required" });
    await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER))
      .rejects.toMatchObject({ code: "subscription_reconnect_required" });
    expect((await refreshState(String(provider.id))).state).toMatchObject({ state: "unknown" });
    expect(vendor.sent).toEqual(["rotating-refresh-0"]);
    // A new login replaces the credential and clears the unknown state.
    __setManagedSubscriptionRefreshClockForTests(null);
    const relogin = rotatingVendor();
    await connect(relogin);
    expect((await refreshState(String(provider.id))).state).toBeNull();
  });

  it("treats a vendor call that ended without a definite refusal as unknown, and a refusal as nothing rotated", async () => {
    if (!db.available || !rainverHome) return;
    const lost = rotatingVendor({ failAfterRotation: true });
    const provider = await connect(lost);
    const pool = getDbPool(db.connectionUri);
    await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER))
      .rejects.toMatchObject({ code: "subscription_reconnect_required" });
    await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER))
      .rejects.toMatchObject({ code: "subscription_reconnect_required" });
    expect(lost.sent).toEqual(["rotating-refresh-0"]);
    // A refusal: the vendor answered, so the token was not spent by this attempt and nothing is left pending.
    const refusing = rotatingVendor();
    refusing.valid.clear();
    await connect(refusing);
    await expect(resolveManagedSubscriptionCredential(adminConfig(), pool, SPACE, String(provider.id), OWNER)).rejects.toThrow(/invalid_grant/);
    expect((await refreshState(String(provider.id))).state).toBeNull();
  });
});

describe("managed subscription login writes only under the authority it still has", () => {
  async function waitingLogin(revoke: (userId: string, spaceId: string) => Promise<void>) {
    const space = randomUUID(), user = randomUUID(), email = `${user}@test.invalid`;
    await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Login','personal',now(),now())`, [space]);
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Admin','active',now(),now(),$2,'system')`, [user, email]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES (gen_random_uuid(),$1,$2,'owner','active',now(),now())`, [space, user]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    __setManagedSubscriptionOAuthForTests(async () => ({
      async login() { await gate; return { type: "oauth", access: "late-access", refresh: "late-refresh", expires: Date.now() + 3_600_000, accountId: "acct" }; },
      async refresh(c) { return c; },
    }));
    __setManagedSubscriptionFetchForTests(async () => new Response("{}", { status: 500 }));
    const login = loginManagedSubscription({ databaseUrl: db.connectionUri, rainverHome, instanceAdminEmail: email } as ServerConfig, "openai_codex", space, user, interaction);
    await revoke(user, space);
    release();
    await expect(login).rejects.toMatchObject({ statusCode: 404 });
    const written = await db.pool.query(`SELECT (SELECT count(*)::int FROM model_providers WHERE owner_user_id=$1) AS p,
      (SELECT count(*)::int FROM credentials WHERE owner_user_id=$1) AS c,
      (SELECT count(*)::int FROM model_provider_space_grants WHERE owner_user_id=$1) AS g`, [user]);
    expect(written.rows[0]).toEqual({ p: 0, c: 0, g: 0 });
  }

  it("writes nothing when the person was disabled while the login waited", async () => {
    if (!db.available || !rainverHome) return;
    await waitingLogin((user) => db.pool.query(`UPDATE users SET status='disabled' WHERE id=$1`, [user]).then(() => undefined));
  });
  it("writes nothing when the Space membership was removed while the login waited", async () => {
    if (!db.available || !rainverHome) return;
    await waitingLogin((user, space) => db.pool.query(`UPDATE space_memberships SET status='removed' WHERE user_id=$1 AND space_id=$2`, [user, space]).then(() => undefined));
  });
  it("writes nothing when instance administration was withdrawn while the login waited", async () => {
    if (!db.available || !rainverHome) return;
    await waitingLogin((user) => db.pool.query(`UPDATE users SET email=$2 WHERE id=$1`, [user, `former-${user}@test.invalid`]).then(() => undefined));
  });
});

describe("one person's several subscription accounts", () => {
  type Dto = Record<string, unknown> & { id: string; name: string };
  let space: string, otherSpace: string, admin: string, member: string, config: ServerConfig;
  /** Synthetic accounts: every sign-in issues its own tokens, and a refresh token is spent once. */
  let signsInAs = "acct-a";
  let logins = 0;
  let spent: string[] = [];
  let expiresIn = 3_600_000;
  let usedPercent = (_access: string) => 10;
  let duringQuota: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    if (!db.available) return;
    [space, otherSpace, admin, member] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    signsInAs = "acct-a"; logins = 0; spent = []; expiresIn = 3_600_000; duringQuota = undefined; usedPercent = () => 10;
    for (const id of [space, otherSpace]) await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Accounts','team',now(),now())`, [id]);
    for (const id of [admin, member]) await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'P','active',now(),now(),$2,'system')`, [id, `${id}@test.invalid`]);
    for (const [s, u, role] of [[space, admin, "owner"], [space, member, "member"], [otherSpace, admin, "owner"]]) {
      await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES (gen_random_uuid(),$1,$2,$3,'active',now(),now())`, [s, u, role]);
    }
    config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: rainverHome, INSTANCE_ADMIN_EMAIL: `${admin}@test.invalid` });
    __setManagedSubscriptionOAuthForTests(async () => ({
      async login() {
        logins += 1;
        return { type: "oauth", access: `access-${logins}`, refresh: `refresh-${logins}`, expires: Date.now() + expiresIn, accountId: signsInAs };
      },
      async refresh(credential) {
        if (spent.includes(credential.refresh)) throw new Error("token refresh failed (400): invalid_grant");
        spent.push(credential.refresh);
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ...credential, access: `${credential.access}-renewed`, refresh: `${credential.refresh}-renewed`, expires: Date.now() + 3_600_000 };
      },
    }));
    __setManagedSubscriptionFetchForTests(async (_url, init) => {
      const access = new Headers(init?.headers).get("authorization")!.replace("Bearer ", "");
      const wait = duringQuota;
      duringQuota = undefined;
      await wait?.();
      return new Response(JSON.stringify({ rate_limit: {
        primary_window: { used_percent: usedPercent(access), limit_window_seconds: 18_000 },
        secondary_window: { used_percent: 1, limit_window_seconds: 604_800 },
      } }), { status: 200 });
    });
  });
  afterEach(() => __setAuthIdentityForTests(null));

  const signIn = (connection?: string, inSpace = space, signal = new AbortController().signal) =>
    loginManagedSubscription(config, "openai_codex", inSpace, admin, { ...interaction, signal }, connection) as Promise<Dto>;
  const listed = async (user = admin, inSpace = space) => await resolveProvidersDbPort(config)!.listProviders(inSpace, user) as Dto[];
  const stored = async (id: string) => (await db.pool.query<{ credential_id: string | null; secret_ref: string | null }>(
    `SELECT p.credential_id,c.secret_ref FROM model_providers p LEFT JOIN credentials c ON c.id=p.credential_id WHERE p.id=$1`, [id])).rows[0]!;
  const session = (p: { id: string }) => (p as Dto & { subscription_quota: { session_pct: number } }).subscription_quota.session_pct;

  it("adds independent Providers, and signs in exactly the one that was named", async (ctx) => {
    if (!db.available) return ctx.skip();
    const first = await signIn("new");
    signsInAs = "acct-b";
    const second = await signIn("new");
    expect([first.name, second.name]).toEqual(["OpenAI Codex subscription", "OpenAI Codex subscription 2"]);
    const before = [await stored(first.id), await stored(second.id)];
    expect(before[0]!.credential_id).not.toBe(before[1]!.credential_id);

    const again = await signIn(second.id);
    expect(again.id).toBe(second.id);
    expect(await stored(first.id)).toEqual(before[0]);
    expect((await stored(second.id)).credential_id).toBe(before[1]!.credential_id);
    expect((await stored(second.id)).secret_ref).not.toBe(before[1]!.secret_ref);
    expect(await listed()).toHaveLength(2);
    // Each is spent through its own Provider id.
    const store = resolveProviderCommandStore(config);
    expect((await store.getInvocationTarget(space, first.id, admin)).candidates[0]!.api_key).toBe("access-1");
    expect((await store.getInvocationTarget(space, second.id, admin)).candidates[0]!.api_key).toBe("access-3");
  });

  it("gives accounts added at the same moment distinct names", async (ctx) => {
    if (!db.available) return ctx.skip();
    const added = await Promise.all([signIn("new"), signIn("new"), signIn("new")]);
    expect(added.map((p) => p.name).sort()).toEqual(["OpenAI Codex subscription", "OpenAI Codex subscription 2", "OpenAI Codex subscription 3"]);
  });

  it("keeps the connection's own name and models when it is signed in again", async (ctx) => {
    if (!db.available) return ctx.skip();
    const provider = await signIn("new");
    await resolveProviderCommandStore(config).updateProvider(space, admin, provider.id, { name: "Work account", default_model: "gpt-custom", available_models: ["gpt-custom"] });
    const again = await signIn(provider.id);
    expect(again).toMatchObject({ name: "Work account", default_model: "gpt-custom" });
    expect(again.available_models).toEqual(expect.arrayContaining(["gpt-custom", "gpt-5.6-sol"]));
  });

  it("refuses to put a definitely different account behind an existing connection", async (ctx) => {
    if (!db.available) return ctx.skip();
    const provider = await signIn("new");
    const before = await stored(provider.id);
    signsInAs = "acct-b";
    await expect(signIn(provider.id)).rejects.toThrow(/different account/);
    expect(await stored(provider.id)).toEqual(before);
    // Disconnecting first is the explicit way to change it.
    await disconnectManagedSubscriptionIn(db.pool, space, admin, provider.id);
    expect(await signIn(provider.id)).toMatchObject({ id: provider.id, has_subscription: true });
  });

  it("disconnects one account only, and brings the same Provider back on a named sign-in", async (ctx) => {
    if (!db.available) return ctx.skip();
    const first = await signIn("new"), second = await signIn("new");
    const kept = await stored(second.id);
    expect(await disconnectManagedSubscriptionIn(db.pool, space, admin, first.id))
      .toMatchObject({ id: first.id, enabled: false, has_subscription: false, subscription_type: "openai_codex", subscription_quota: null });
    expect(await stored(second.id)).toEqual(kept);
    expect((await listed()).find((p) => p.id === first.id)).toMatchObject({ enabled: false, subscription_type: "openai_codex" });
    // A disconnected account is private too, even switched on by hand; so is a connected one.
    await resolveProviderCommandStore(config).updateProvider(space, admin, first.id, { enabled: true });
    expect(await listed(member)).toEqual([]);
    expect(await signIn(first.id)).toMatchObject({ id: first.id, name: first.name, enabled: true, has_subscription: true });
    expect(await listed()).toHaveLength(2);
  });

  it("renews two sign-ins of the same account independently, each once", async (ctx) => {
    if (!db.available) return ctx.skip();
    expiresIn = -1;
    const first = await signIn("new"), second = await signIn("new");
    const pool = getDbPool(db.connectionUri);
    const resolved = await Promise.all([first, first, second, second].map((p) => resolveManagedSubscriptionCredential(config, pool, space, p.id, admin)));
    expect(resolved.map((r) => r.credential.access)).toEqual(["access-1-renewed", "access-1-renewed", "access-2-renewed", "access-2-renewed"]);
    expect([...spent].sort()).toEqual(["refresh-1", "refresh-2"]);
  });

  describe("in one call, when the first account's sign-in cannot be renewed", () => {
    let keysSent: string[];
    let keyStatus: number;
    beforeEach(() => {
      keysSent = []; keyStatus = 200;
      __setProviderHttpClientForTests({
        async fetch(_url, init) {
          keysSent.push(new Headers(init?.headers).get("authorization")!.replace("Bearer ", ""));
          return openAiChatResponse(keyStatus === 200
            ? { choices: [{ message: { content: "ok" } }], model: "gpt-test", usage: {} }
            : { error: { message: "payment required" } }, keyStatus);
        },
      });
    });
    afterEach(() => __setProviderHttpClientForTests(null));

    /** Two accounts due for renewal, the first one's refused by the vendor, and an API-key Provider. */
    async function setUp() {
      expiresIn = -1;
      const store = resolveProviderCommandStore(config);
      const first = await signIn("new"), second = await signIn("new");
      const keyed = await store.createProvider(space, admin, { name: "Key", provider_type: "openai", base_url: "https://api.openai.com/v1", api_key: "sk-test", default_model: "gpt-test" }) as Dto;
      spent.push("refresh-1");
      const row = async () => (await db.pool.query(`SELECT c.* FROM credentials c JOIN model_providers p ON p.credential_id=c.id WHERE p.id=$1`, [second.id])).rows[0];
      const before = await row();
      const ask = async (own: string, chain?: string[]) => {
        if (chain) await store.putTaskPolicy(space, admin, "reflector", chain.map((provider_id) => ({ provider_id, model: null })));
        return completeProviderText(store, space, { provider_id: own, task: chain ? "reflector" : null, system: "s", user: "u",
          spend: { kind: "person", user_id: admin }, metering: { subject_user_id: admin } });
      };
      /** Neither renewed, sent, nor even marked as being renewed. */
      const secondUntouched = async () => { expect(spent).toEqual(["refresh-1"]); expect(await row()).toEqual(before); };
      return { store, first, second, keyed, ask, secondUntouched };
    }

    it("answers with that failure and leaves the second account untouched, in a chain or as the caller's own", async (ctx) => {
      if (!db.available) return ctx.skip();
      const { first, second, ask, secondUntouched } = await setUp();
      await expect(ask(first.id, [first.id, second.id])).rejects.toThrow(/invalid_grant/);
      await secondUntouched();
      await expect(ask(second.id, [first.id])).rejects.toThrow(/invalid_grant/);
      await secondUntouched();
      expect(keysSent).toEqual([]);
    });

    it("still reaches another Provider, from the chain or as the caller's own", async (ctx) => {
      if (!db.available) return ctx.skip();
      const { first, second, keyed, ask, secondUntouched } = await setUp();
      expect((await ask(second.id, [first.id, second.id, keyed.id])).provider_id).toBe(keyed.id);
      expect((await ask(keyed.id, [first.id, second.id])).provider_id).toBe(keyed.id);
      expect(keysSent).toEqual(["sk-test", "sk-test"]);
      await secondUntouched();
    });

    it("holds along one Provider's fallback list, and keeps that Provider's failure", async (ctx) => {
      if (!db.available) return ctx.skip();
      const { store, first, second, keyed, ask, secondUntouched } = await setUp();
      await store.updatePoolConfig(space, admin, keyed.id, { fallback_provider_ids: [first.id, second.id] });
      keyStatus = 402;
      await expect(ask(keyed.id)).rejects.toMatchObject({ resilience: { failure_class: "payment_required" } });
      await secondUntouched();
    });

    it("does not count an account the caller may not use, and renews the one the call names", async (ctx) => {
      if (!db.available) return ctx.skip();
      const { store, second, ask } = await setUp();
      const admitted = vi.fn();
      await expect(store.getInvocationTarget(space, second.id, member, admitted)).rejects.toThrow(/only be used by their owner/);
      expect(admitted).not.toHaveBeenCalled();
      await ask(second.id).catch(() => undefined);
      expect(spent).toEqual(["refresh-1", "refresh-2"]);
    });
  });

  it("does not write an earlier sign-in's quota over the one that replaced it", async (ctx) => {
    if (!db.available) return ctx.skip();
    usedPercent = (access) => (access === "access-1" ? 90 : 5);
    const provider = await signIn("new"), other = await signIn("new");
    expect([session(provider), session(other)]).toEqual([90, 5]);
    duringQuota = async () => { await signIn(provider.id); };
    expect(session(await refreshManagedSubscriptionQuota(config, space, admin, provider.id) as Dto)).toBe(5);
    expect(session((await listed()).find((p) => p.id === provider.id)!)).toBe(5);
    // An uninterrupted read still lands, on its own account only.
    usedPercent = () => 42;
    expect(session(await refreshManagedSubscriptionQuota(config, space, admin, provider.id) as Dto)).toBe(42);
    expect(session((await listed()).find((p) => p.id === other.id)!)).toBe(5);
  });

  it("writes nothing when the sign-in was left before it finished", async (ctx) => {
    if (!db.available) return ctx.skip();
    const left = new AbortController();
    duringQuota = async () => left.abort();
    await expect(signIn("new", space, left.signal)).rejects.toThrow();
    expect(await listed()).toEqual([]);
    expect(await signIn("new")).toMatchObject({ name: "OpenAI Codex subscription" });
  });

  it("answers a target that is not this person's subscription in this Space before contacting the vendor", async (ctx) => {
    if (!db.available) return ctx.skip();
    const mine = await signIn("new"), elsewhere = await signIn("new", otherSpace);
    const keyed = await resolveProviderCommandStore(config).createProvider(space, admin, { name: "Key", provider_type: "openai", base_url: "https://api.openai.com/v1", api_key: "sk-test" }) as Dto;
    const before = logins;
    const app = buildModuleServer(config, [providersModule]);
    try {
      const open = (query: string) => app.inject({ method: "GET", url: `/api/v1/providers/subscriptions/login/stream?${query}`, headers: { "x-rainver-space-id": space } });
      __setAuthIdentityForTests({ spaceId: space, userId: admin });
      for (const target of [elsewhere.id, keyed.id, randomUUID()]) expect((await open(`type=openai_codex&connection=${target}`)).statusCode).toBe(404);
      expect((await open(`type=anthropic&connection=${mine.id}`)).statusCode).toBe(404);
      expect((await open("type=openai_codex&connection=")).statusCode).toBe(400);
      __setAuthIdentityForTests({ spaceId: space, userId: member });
      expect((await open("type=openai_codex&connection=new")).statusCode).toBe(403);
      expect(logins).toBe(before);
      __setAuthIdentityForTests({ spaceId: space, userId: admin });
      const done = await open(`type=openai_codex&connection=${mine.id}`);
      expect(done.payload).toContain('"type":"connected"');
      expect(done.payload).not.toMatch(/access-|refresh-/);
    } finally { await app.close(); }
    // The write checks the target again under its own lock.
    await expect(signIn(elsewhere.id)).rejects.toMatchObject({ statusCode: 404 });
  });
});
