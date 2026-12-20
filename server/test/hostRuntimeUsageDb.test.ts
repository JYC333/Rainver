import {randomUUID} from 'node:crypto';
import {seedSpaceOwnerProject,seedRun,seedSpaceMember} from './support/domainSeeds.js';
import {PgSessionRepository} from '../src/modules/sessions/repository.js';
import {conversationQuota} from '../src/modules/rooms/quotaGate.js';
import {canManageHost,lockManagedHost} from '../src/modules/hosts/hostCommands.js';
import { Client } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { sharedHostConnectionRegistry, type HostConnectionRegistry } from "../src/modules/hosts/connectionRegistry.js";
import {
  listHostRuntimeChanges,
  mergeRunQuota,
  readHostUsage,
  recordHostRuntimeChange,
  refreshAllHostUsage,
  refreshResetClaudeUsage,
  refreshHostUsage,
  invalidateHostUsage,
  usageFailureEndsReading,
  HOST_USAGE_REFRESH_INTERVAL_SECONDS,
} from "../src/modules/hosts/usageService.js";
import { cachedLoginReading, liveQuotaSource } from "../src/modules/rooms/subscriptionLogins.js";
import { readSubscriptionQuotaPools, readSubscriptionUsage } from "../src/modules/hosts/subscriptionUsage.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { waitForLockWaiter } from "./support/lockWait.js";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { hostsModule } from "../src/modules/hosts/index.js";
import { hostCommandHarness, seedHostCommandSpace } from "./support/hostCommandHarness.js";

/**
 * Subscription quota is readable only on the host that holds the login (ADR
 * 0016 §7), so the control plane asks and caches. These pin what is cached —
 * numbers and a reason, never a credential — and that the cache is the only
 * thing a page read touches.
 */
const db = useTestDatabase(import.meta.filename);

afterEach(() => { __setAuthIdentityForTests(null); });

function registry(answers: Record<string, unknown>, online = true): HostConnectionRegistry {
  return {
    isOnline: () => online,
    requestUsageProbe: (_hostId: string, frame: { runtime_key: string }) =>
      Promise.resolve(answers[frame.runtime_key] ?? {
        available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null,
        error: "no answer",
      }),
  } as unknown as HostConnectionRegistry;
}

beforeEach(async () => {
  if (!db.available) return;
  const now = new Date().toISOString();
  await resetTables(db.pool, ["hosts", "machines", "users"], { cascade: true });
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ('user-1', 'Owner', 'active', $1, $1, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [now],
  );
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
       $2::jsonb, $1, $1, $1
     )`,
    [now, JSON.stringify({
      runtimes: [], versions: {},
      installations: {
        claude_code: [{ id: "own", version: "1.0.0", logged_in: true, options: null }],
        codex_cli: [{ id: "managed:2.0.0", version: "2.0.0", logged_in: false, options: null }],
        opencode: [{ id: "own", version: "3.0.0", logged_in: true, options: null }],
      },
    })],
  );
});

describe("host subscription quota cache (real Postgres)", () => {
  it("preserves Antigravity model windows through the shared quota cache", async (ctx) => {
    if (!db.available) return ctx.skip();
    const windows = [{ id: "gemini-weekly", label: "Gemini weekly", used_pct: 62, resets: null }];
    await refreshHostUsage(db.pool, "host-1", "acp_antigravity_acp", "managed:1.4.3", registry({
      acp_antigravity_acp: { available: true, session_pct: null, session_resets: null, week_pct: 62, week_resets: null, error: null, windows },
    }));
    const cached = (await readHostUsage(db.pool, "host-1")).find(row => row.runtime_key === "acp_antigravity_acp");
    expect(cached?.quota.windows).toEqual(windows);
  });

  it("caches what the host answered, including a reason it could not answer", async (ctx) => {
    if (!db.available) return ctx.skip();
    const answered = await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
      claude_code: { available: true, session_pct: 61, session_resets: "Resets soon", week_pct: 18, week_resets: null, error: null },
    }));

    expect(answered.quota).toMatchObject({ available: true, session_pct: 61, week_pct: 18 });
    const [cached] = await readHostUsage(db.pool, "host-1");
    expect(cached).toMatchObject({ runtime_key: "claude_code", installation: "own" });
    expect(cached!.quota.session_pct).toBe(61);
  });

  it("refuses a runtime without a declared reader: no probe, no cached row", async (ctx) => {
    if (!db.available) return ctx.skip();
    let probed = false;
    const watching = {
      isOnline: () => true,
      requestUsageProbe: () => { probed = true; return Promise.resolve({} as never); },
    } as unknown as HostConnectionRegistry;

    // OpenCode bills through whichever provider it is pointed at, and MiniMax
    // Code's login has no trusted quota source. Launching either is a CLI
    // launch for no information, and a row would enter the quota pools.
    for (const runtime of ["opencode", "acp_minimax_code"]) {
      await expect(refreshHostUsage(db.pool, "host-1", runtime, "own", watching)).rejects.toMatchObject({ statusCode: 422 });
    }
    expect(probed).toBe(false);
    expect(await readHostUsage(db.pool, "host-1")).toEqual([]);
  });

  it("sweeps only copies someone has logged into, on hosts that are actually connected", async (ctx) => {
    if (!db.available) return ctx.skip();
    const asked: string[] = [];
    const watching = {
      isOnline: () => true,
      requestUsageProbe: (_hostId: string, frame: { runtime_key: string; installation: string }) => {
        asked.push(`${frame.runtime_key}:${frame.installation}`);
        return Promise.resolve({
          available: true, session_pct: 5, session_resets: null, week_pct: null, week_resets: null, error: null,
        });
      },
    } as unknown as HostConnectionRegistry;

    const probed = await refreshAllHostUsage(db.pool, watching);

    // codex_cli reports `logged_in: false` and opencode has no quota, so the
    // only copy worth a round trip is Claude's.
    expect(asked).toEqual(["claude_code:own"]);
    expect(probed).toBe(1);
  });

  it("skips a host whose row says online but whose socket is gone", async (ctx) => {
    if (!db.available) return ctx.skip();
    expect(await refreshAllHostUsage(db.pool, registry({}, false))).toBe(0);
    expect(await readHostUsage(db.pool, "host-1")).toEqual([]);
  });

  it("folds a Run's live reading into one window without blanking the other", async (ctx) => {
    if (!db.available) return ctx.skip();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
      claude_code: { available: true, session_pct: 10, session_resets: null, week_pct: 40, week_resets: "Resets later", error: null },
    }));

    await mergeRunQuota(db.pool, {
      hostId: "host-1",
      runtimeKey: "claude_code",
      installation: "own",
      quota: { rate_limit_type: "five_hour", utilization: 0.72, resets_at: 1_800_000_000 },
    });

    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row!.quota.session_pct).toBe(72);
    // A partial reading must not erase what the last probe knew about the
    // other window.
    expect(row!.quota.week_pct).toBe(40);
    expect(row!.quota.week_resets).toBe("Resets later");
  });

  it("updates the overall week from an explicitly named seven-day reading", async (ctx) => {
    if (!db.available) return ctx.skip();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
      claude_code: { available: true, session_pct: 10, session_resets: "Resets soon", week_pct: 40, week_resets: null, error: null },
    }));

    await mergeRunQuota(db.pool, {
      hostId: "host-1", runtimeKey: "claude_code", installation: "own",
      quota: { rate_limit_type: "seven_day", utilization: 0.72, resets_at: 1_800_000_000 },
    });

    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row!.quota).toMatchObject({
      session_pct: 10, session_resets: "Resets soon", week_pct: 72,
      week_resets: `Resets ${new Date(1_800_000_000_000).toISOString()}`,
    });
  });

  it.for(["seven_day_fable", "seven_day_sonnet", "seven_day_opus", "seven_day_oauth_apps", "weekly", "some_new_window"])(
    "does not overwrite the account reading or its freshness with %s", async (rateLimitType, ctx) => {
      if (!db.available) return ctx.skip();
      await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
        claude_code: { available: true, session_pct: 10, session_resets: null, week_pct: 40, week_resets: null, error: null },
      }));
      const [before] = await readHostUsage(db.pool, "host-1");

      await mergeRunQuota(db.pool, {
        hostId: "host-1",
        runtimeKey: "claude_code",
        installation: "own",
        quota: { rate_limit_type: rateLimitType, utilization: 0.99, resets_at: 1 },
      });

      const [row] = await readHostUsage(db.pool, "host-1");
      expect(row?.checked_at).toEqual(before?.checked_at);
      expect(row?.quota.session_pct).toEqual(before?.quota.session_pct);
      expect(row?.quota.week_pct).toEqual(before?.quota.week_pct);
      if (/^(five_hour|seven_day)_/.test(rateLimitType)) {
        expect(row?.quota.windows?.find(item => item.id === rateLimitType)?.used_pct).toBe(99);
      } else {
        expect(row).toEqual(before);
      }
    },
  );

  it("retains an unexpired live model reading when a refresh omits it", async (ctx) => {
    if (!db.available) return ctx.skip();
    await mergeRunQuota(db.pool, {
      hostId: "host-1", runtimeKey: "claude_code", installation: "own",
      quota: { rate_limit_type: "seven_day_fable", utilization: 0.8, resets_at: Date.now() / 1000 + 3600 },
    });
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
      claude_code: { available: true, session_pct: 20, session_resets: null, week_pct: 40, week_resets: null, error: null },
    }));
    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row?.quota.windows?.find(window => window.id === "seven_day_fable")?.used_pct).toBe(80);
    expect(row?.quota.week_pct).toBe(40);
  });

  it("does not create an overall reading from a model-specific week", async (ctx) => {
    if (!db.available) return ctx.skip();
    await mergeRunQuota(db.pool, {
      hostId: "host-1", runtimeKey: "claude_code", installation: "own",
      quota: { rate_limit_type: "seven_day_fable", utilization: 0.99, resets_at: 1_800_000_000 },
    });
    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row?.quota).toMatchObject({ session_pct: null, week_pct: null });
    expect(row?.quota.windows?.[0]).toMatchObject({ id: "seven_day_fable", used_pct: 99 });
  });
});

describe("subscription account projection (real Postgres)", () => {
  const account = { provider: "anthropic" as const, product: "claude" as const, account_id: "a".repeat(64), organization_id: "b".repeat(64) };
  const quota = (session: number, identity: typeof account | null = account) => ({ available: true, account: identity, session_pct: session, session_resets: null, week_pct: null, week_resets: null, error: null });
  it("carries Cursor billing boundaries through cache, Usage and Room display only", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json, '{installations,acp_cursor}', capabilities_json#>'{installations,claude_code}') WHERE id='host-1'`);
    const window = { id: "cursor_billing_cycle", label: "Billing cycle", scope: "account", used_pct: 44,
      starts_at: "2020-01-01T00:00:00.000Z", resets: "Resets 2099-01-01T00:00:00.000Z" };
    await refreshHostUsage(db.pool, "host-1", "acp_cursor", "own", registry({
      acp_cursor: { ...quota(0, null), session_pct: null, windows: [window] },
    }));
    const pools = await readSubscriptionQuotaPools(db.pool, "user-1", true);
    expect(pools.flatMap(pool => pool.windows)).toMatchObject([window]);
    const login = await cachedLoginReading(db.pool, { host_id: "host-1", host_name: "Server", runtime_key: "acp_cursor", installation: "own" });
    expect(login.display_windows).toMatchObject([{ starts_at: window.starts_at, resets: window.resets, utilization: 44 }]);
    expect(login.window).toBeNull();
  });

  it("checks one online Claude copy at a reset even when both windows cross, with no forced retry", async ctx => {
    if (!db.available) return ctx.skip();
    const end = Date.now() + 60_000;
    const resets = "Resets " + new Date(end).toISOString();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({
      claude_code: { ...quota(3), session_resets: resets, week_pct: 9, week_resets: resets },
    }));
    const online = registry({ claude_code: quota(1) });
    const probe = vi.spyOn(online, "requestUsageProbe");
    expect(await refreshResetClaudeUsage(db.pool, end - 60_000, end - 1, online)).toBe(0);
    expect(await refreshResetClaudeUsage(db.pool, end - 1, end, registry({}, false))).toBe(0);
    expect(await refreshResetClaudeUsage(db.pool, end - 1, end, online)).toBe(1);
    expect(await refreshResetClaudeUsage(db.pool, end, end + 60_000, online)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe.mock.calls[0]![1].force).not.toBe(true);
    expect((await readHostUsage(db.pool, "host-1"))[0]?.quota.session_pct).toBe(1);
  });
  async function remote(id: string, owner = "user-1") {
    await db.pool.query(`INSERT INTO machines(id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES($1,$2,$1,'desktop',now(),now())`, [id, owner]);
    await db.pool.query(`INSERT INTO hosts(id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,last_heartbeat_at,created_at,updated_at)
      VALUES($1,$2,$1,$1,'remote','linux_native','online',$3::jsonb,now(),now(),now())`, [id, owner, JSON.stringify({ installations: { claude_code: [{ id: "own", logged_in: true, version: "1", options: null }] } })]);
  }
  it("deduplicates copies across visible Hosts and filters other owners before grouping", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES('user-2','Other','active','other@test.invalid','system',now(),now())`);
    await remote("private-host", "user-2");
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(10) }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: quota(20) }));
    await refreshHostUsage(db.pool, "private-host", "claude_code", "own", registry({ claude_code: quota(99) }));
    // Both probes can land in one millisecond; make "visible-host is newer" explicit.
    const earlier = new Date(Date.now() - 60_000).toISOString();
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1, quota_json=jsonb_set(quota_json,'{window_checked_at}',$2::jsonb) WHERE host_id='host-1'`, [earlier, JSON.stringify({ session: earlier })]);
    const admin = await readSubscriptionQuotaPools(db.pool, "user-1", true);
    expect(admin).toHaveLength(2); // The unchecked Codex installation stays independent.
    const shared = admin.find(pool => pool.account);
    expect(shared?.connections.map(item => item.host_id).sort()).toEqual(["host-1", "visible-host"]);
    expect(shared?.windows[0]?.used_pct).toBe(20);
    expect(JSON.stringify(admin)).not.toContain("private-host");
    const member = await readSubscriptionQuotaPools(db.pool, "user-1", false);
    expect(member).toHaveLength(1);
    expect(member[0]?.connections.map(item => item.host_id)).toEqual(["visible-host"]);
    expect(member[0]?.windows[0]?.used_pct).toBe(20);
  });
  it("lists installed copies without a reader as unsupported, under the same Host gate and without probing", async ctx => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES('user-2','Other','active','other@test.invalid','system',now(),now())`);
    for (const [id, owner] of [["visible-host", "user-1"], ["private-host", "user-2"]] as const) {
      await db.pool.query(`INSERT INTO machines(id,owner_user_id,display_name,device_kind,created_at,updated_at) VALUES($1,$2,$1,'desktop',now(),now())`, [id, owner]);
      await db.pool.query(`INSERT INTO hosts(id,owner_user_id,machine_id,name,kind,environment_kind,status,capabilities_json,last_heartbeat_at,created_at,updated_at)
        VALUES($1,$2,$1,$1,'remote','linux_native','online',$3::jsonb,now(),now(),now())`, [id, owner, JSON.stringify({ installations: {
          acp_minimax_code: [{ id: "managed:0.8.8", logged_in: true, version: "0.8.8", options: null }],
          acp_cursor: [{ id: "own", logged_in: true, version: "1", options: null }],
        } })]);
    }
    const probe = vi.fn();
    const admin = await readSubscriptionUsage(db.pool, "user-1", true);
    expect(admin.unsupported.map(item => [item.host_id, item.runtime_key, item.installation])).toEqual([
      ["host-1", "opencode", "own"],
      ["visible-host", "acp_minimax_code", "managed:0.8.8"],
    ]);
    expect(admin.unsupported.find(item => item.runtime_key === "acp_minimax_code")?.runtime_name).not.toBe("");
    // Unsupported copies never enter a pool; Cursor stays a supported display-only pool.
    expect(admin.items.flatMap(pool => pool.connections.map(item => item.runtime_key))).not.toContain("acp_minimax_code");
    expect(admin.items.some(pool => pool.connections.some(item => item.runtime_key === "acp_cursor" && item.host_id === "visible-host"))).toBe(true);
    expect(JSON.stringify(admin)).not.toContain("private-host");
    const member = await readSubscriptionUsage(db.pool, "user-1", false);
    expect(member.unsupported.map(item => item.host_id)).toEqual(["visible-host"]);
    expect((await readSubscriptionUsage(db.pool, "user-2", false)).unsupported.map(item => item.host_id)).toEqual(["private-host"]);
    expect(probe).not.toHaveBeenCalled();
    expect(await db.pool.query("SELECT 1 FROM host_runtime_usage")).toMatchObject({ rowCount: 0 });
  });
  it("does not merge unidentified copies or independent organizations", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(40, null) }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: quota(40, null) }));
    expect((await readSubscriptionQuotaPools(db.pool, "user-1", true)).filter(pool => pool.windows.length)).toHaveLength(2);
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(40) }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: quota(40, { ...account, organization_id: "c".repeat(64) }) }));
    expect((await readSubscriptionQuotaPools(db.pool, "user-1", true)).filter(pool => pool.account)).toHaveLength(2);
  });
  it("groups Codex email identities across server and personal Host without merging workspaces or people", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    await db.pool.query(`UPDATE hosts SET capabilities_json = $1::jsonb WHERE id = 'visible-host'`,
      [JSON.stringify({ installations: { codex_cli: [{ id: "own", logged_in: true, version: "1", options: null }] } })]);
    await db.pool.query(`UPDATE hosts SET capabilities_json = jsonb_set(capabilities_json, '{installations,codex_cli,0,logged_in}', 'true') WHERE id = 'host-1'`);
    const identity = { provider: "openai" as const, product: "codex" as const, identity_kind: "email" as const,
      account_id: "d".repeat(64), organization_id: "e".repeat(64) };
    const reading = { ...quota(42), account: identity, account_display: { email: "person@example.test", workspace_name: "Personal" } };
    await refreshHostUsage(db.pool, "host-1", "codex_cli", "managed:2.0.0", registry({ codex_cli: reading }));
    const newerDisplay = { ...reading.account_display, workspace_name: "Personal renamed" };
    await refreshHostUsage(db.pool, "visible-host", "codex_cli", "own", registry({ codex_cli: { ...reading, account_display: newerDisplay } }));
    await db.pool.query(
      `UPDATE host_runtime_usage SET checked_at = CASE host_id WHEN 'host-1' THEN '2026-10-20T12:00:00.100Z'::timestamptz ELSE '2026-10-20T12:00:00.900Z'::timestamptz END
        WHERE runtime_key = 'codex_cli' AND host_id IN ('host-1', 'visible-host')`,
    );
    const pools = await readSubscriptionQuotaPools(db.pool, "user-1", true);
    const codex = pools.filter(pool => pool.account?.product === "codex");
    expect(codex).toHaveLength(1);
    expect(codex[0]?.connections.map(item => item.host_id).sort()).toEqual(["host-1", "visible-host"]);
    expect(codex[0]?.windows[0]?.used_pct).toBe(42);
    expect(codex[0]?.account_display).toEqual(newerDisplay);
    expect((await readHostUsage(db.pool, "host-1")).find(row => row.runtime_key === "codex_cli")?.quota.account_display).toEqual(reading.account_display);
    expect(JSON.stringify(await readSubscriptionQuotaPools(db.pool, "other-viewer", false))).not.toContain("person@example.test");
    for (const other of [{ ...identity, organization_id: "f".repeat(64) }, { ...identity, account_id: "f".repeat(64) }]) {
      await refreshHostUsage(db.pool, "visible-host", "codex_cli", "own", registry({ codex_cli: { ...reading, account: other } }));
      expect((await readSubscriptionQuotaPools(db.pool, "user-1", true)).filter(pool => pool.account?.product === "codex")).toHaveLength(2);
    }
  });
  it("sweeps each login once per 15-minute pass, shared by every reader, and skips a copy just read", async ctx => {
    if (!db.available) return ctx.skip();
    expect(HOST_USAGE_REFRESH_INTERVAL_SECONDS).toBe(15 * 60);
    let probes = 0;
    const answers: Array<(value: unknown) => void> = [];
    const counting = {
      isOnline: () => true,
      requestUsageProbe: () => { probes += 1; return new Promise(resolve => { answers.push(resolve); }); },
    } as unknown as HostConnectionRegistry;
    // The scheduled pass and a concurrent explicit refresh of the same copy share one provider query.
    const sweep = refreshAllHostUsage(db.pool, counting);
    await vi.waitFor(() => expect(probes).toBe(1));
    const joined = refreshHostUsage(db.pool, "host-1", "claude_code", "own", counting);
    expect(probes).toBe(1);
    answers[0]!(quota(30));
    expect(await sweep).toBe(1);
    expect((await joined).quota.session_pct).toBe(30);
    const login = { host_id: "host-1", host_name: "Server", runtime_key: "claude_code", installation: "own" };
    // Any number of conversations reading this login read the cache: no further probe.
    const reads = await Promise.all([1, 2, 3].map(() => cachedLoginReading(db.pool, login)));
    expect(probes).toBe(1);
    expect(new Set(reads.map(read => read.login_key)).size).toBe(1);
    expect(reads[0]!.window).toMatchObject({ kind: "session", utilization: 30 });
    // Fake clock: a pass seven minutes later skips the fresh copy; one past half the cadence asks again.
    const checked = Date.parse(reads[0]!.checked_at!);
    expect(await refreshAllHostUsage(db.pool, counting, { now: () => checked + 7 * 60_000 })).toBe(0);
    expect(probes).toBe(1);
    const next = refreshAllHostUsage(db.pool, counting, { now: () => checked + 15 * 60_000 });
    await vi.waitFor(() => expect(probes).toBe(2));
    answers[1]!(quota(35));
    expect(await next).toBe(1);
  });
  it("retries a transiently failed copy on the next pass instead of treating it as fresh", async ctx => {
    if (!db.available) return ctx.skip();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(80) }));
    const measured = new Date(Date.now() - 20 * 60_000).toISOString();
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1 WHERE host_id='host-1'`, [measured]);
    const offline = registry({ claude_code: { available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error: "Host is offline" } });
    expect(await refreshAllHostUsage(db.pool, offline)).toBe(1);
    const [kept] = await readHostUsage(db.pool, "host-1");
    expect(new Date(kept!.checked_at).toISOString()).toBe(measured);
    expect(await refreshAllHostUsage(db.pool, offline)).toBe(1);
  });
  it("keeps millisecond freshness when an account window uses the row clock", async ctx => {
    if (!db.available) return ctx.skip();
    const online = registry({ claude_code: quota(80) });
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", online);
    const checkedAt = "2026-11-12T10:00:00.900Z";
    await db.pool.query(
      "UPDATE host_runtime_usage SET checked_at=$1, quota_json=quota_json-'window_checked_at' WHERE host_id='host-1' AND runtime_key='claude_code' AND installation='own'",
      [checkedAt],
    );
    const expiresAt = Date.parse(checkedAt) + 60_000;
    expect(await refreshAllHostUsage(db.pool, online, { now: () => expiresAt - 1, freshForMs: 60_000 })).toBe(0);
    expect(await refreshAllHostUsage(db.pool, online, { now: () => expiresAt, freshForMs: 60_000 })).toBe(1);
  });
  it("still sweeps a copy whose Runs keep refreshing only one window", async ctx => {
    if (!db.available) return ctx.skip();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.parse("2026-11-12T10:00:00.000Z");
      vi.setSystemTime(t0);
      let probes = 0;
      const full = {
        isOnline: () => true,
        requestUsageProbe: () => { probes += 1; return Promise.resolve({ ...quota(20), week_pct: 60, week_resets: "Resets later" }); },
      } as unknown as HostConnectionRegistry;
      await refreshHostUsage(db.pool, "host-1", "claude_code", "own", full);
      expect(probes).toBe(1);
      const runReport = async (minutes: number) => {
        vi.setSystemTime(t0 + minutes * 60_000);
        await mergeRunQuota(db.pool, {
          hostId: "host-1", runtimeKey: "claude_code", installation: "own",
          quota: { rate_limit_type: "five_hour", utilization: 0.3, resets_at: 1_800_000_000 },
        });
      };
      // Runs keep reporting the session window: the row's clock moves, the week's does not.
      await runReport(5);
      expect(await refreshAllHostUsage(db.pool, full, { now: () => t0 + 5 * 60_000 })).toBe(0);
      await runReport(10);
      const [partial] = await readHostUsage(db.pool, "host-1");
      expect(Date.parse(partial!.checked_at)).toBe(t0 + 10 * 60_000);
      expect(Date.parse(partial!.quota.window_checked_at!.week!)).toBe(t0);
      // Ten minutes after the last full measurement the sweep asks again, despite a reading just now.
      expect(await refreshAllHostUsage(db.pool, full, { now: () => t0 + 10 * 60_000 })).toBe(1);
      expect(probes).toBe(2);
      const [measured] = await readHostUsage(db.pool, "host-1");
      expect(Date.parse(measured!.quota.window_checked_at!.week!)).toBe(t0 + 10 * 60_000);
      // Fully measured: the next pass inside half the cadence skips it again.
      await runReport(14);
      expect(await refreshAllHostUsage(db.pool, full, { now: () => t0 + 14 * 60_000 })).toBe(0);
      expect(probes).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
  it("keys a conversation's login by copy and current account, without naming the account", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    const server = { host_id: "host-1", host_name: "Server", runtime_key: "claude_code", installation: "own" };
    const laptop = { ...server, host_id: "visible-host", host_name: "visible-host" };
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: {...quota(75),week_pct:35} }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: {...quota(75),week_pct:35} }));
    const first = await cachedLoginReading(db.pool, server);
    expect(first.windows.map(w=>w.kind)).toEqual(['session','week']);
    const context={spaceId:'space-a',sessionId:'session-a'};
    const scoped=await cachedLoginReading(db.pool,server,context);
    expect((await cachedLoginReading(db.pool,laptop,context)).pool_key).toBe(scoped.pool_key);
    expect((await cachedLoginReading(db.pool,server,{...context,sessionId:'other'})).pool_key).not.toBe(scoped.pool_key);
    expect((await cachedLoginReading(db.pool,server,{...context,spaceId:'other'})).pool_key).not.toBe(scoped.pool_key);
    expect(first.login_key).toMatch(/^[0-9a-f]{24}$/);
    expect(first.login_key).not.toContain(account.account_id.slice(0, 8));
    // The same account on another Host is not correlatable through the key.
    expect((await cachedLoginReading(db.pool, laptop)).login_key).not.toBe(first.login_key);
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(76) }));
    expect((await cachedLoginReading(db.pool, server)).login_key).toBe(first.login_key);
    // Signed in to another account: a new key, so a dismissal of the old one does not carry over.
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(76, { ...account, account_id: "c".repeat(64) }) }));
    expect((await cachedLoginReading(db.pool, server)).login_key).not.toBe(first.login_key);
  });
  it("does not retain the previous account's model windows after a login switch", async ctx => {
    if (!db.available) return ctx.skip();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: { ...quota(10), windows: [{ id: "seven_day_fable", label: "Fable weekly", used_pct: 99, resets: new Date(Date.now()+3600000).toISOString() }] } }));
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(5, { ...account, account_id: "c".repeat(64) }) }));
    const pools = await readSubscriptionQuotaPools(db.pool, "user-1", true);
    expect(pools.find(pool => pool.account)?.windows.map(item => item.id)).toEqual(["session"]);
    await db.pool.query(`UPDATE hosts SET capabilities_json = jsonb_set(capabilities_json,'{installations,claude_code,0,logged_in}','false') WHERE id='host-1'`);
    expect((await readSubscriptionQuotaPools(db.pool, "user-1", true)).some(pool => pool.account)).toBe(false);
  });
  it("invalidates a slow probe when login starts instead of restoring the old account", async ctx => {
    if (!db.available) return ctx.skip();
    let answer!: (value: ReturnType<typeof quota>) => void;
    const pending = refreshHostUsage(db.pool, "host-1", "claude_code", "own", { requestUsageProbe: () => new Promise(resolve => { answer = resolve; }) } as unknown as HostConnectionRegistry);
    await invalidateHostUsage(db.pool, "host-1", "claude_code", "own");
    answer(quota(95));
    await expect(pending).rejects.toMatchObject({ statusCode: 409 });
    expect(await readHostUsage(db.pool, "host-1")).toEqual([]);
  });
  it("keeps each window's actual measurement time when a later Run updates only one", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: { ...quota(10), week_pct: 80 } }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: { ...quota(20), week_pct: 30 } }));
    const old = new Date(Date.now() - 120000).toISOString();
    const newer = new Date(Date.now() - 60000).toISOString();
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1, quota_json=jsonb_set(quota_json,'{window_checked_at}',$2::jsonb) WHERE host_id='host-1'`, [old, JSON.stringify({ session: old, week: old })]);
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1, quota_json=jsonb_set(quota_json,'{window_checked_at}',$2::jsonb) WHERE host_id='visible-host'`, [newer, JSON.stringify({ session: newer, week: newer })]);
    await mergeRunQuota(db.pool, { hostId: "host-1", runtimeKey: "claude_code", installation: "own", quota: { rate_limit_type: "five_hour", utilization: 0.9, resets_at: Date.now()/1000+3600 } });
    const pooled = (await readSubscriptionQuotaPools(db.pool, "user-1", true)).find(item => item.account);
    expect(pooled?.windows.find(item => item.id === "session")?.used_pct).toBe(90);
    expect(pooled?.windows.find(item => item.id === "week")).toMatchObject({ used_pct: 30, checked_at: newer });
  });
  it("serves the account projection through current Host permissions, including the built-in admin gate", async ctx => {
    if (!db.available) return ctx.skip();
    await remote("visible-host");
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: quota(80) }));
    await refreshHostUsage(db.pool, "visible-host", "claude_code", "own", registry({ claude_code: quota(20) }));
    const email = (await db.pool.query<{email:string}>("SELECT email FROM users WHERE id='user-1'")).rows[0]!.email;
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri, INSTANCE_ADMIN_EMAIL: email }), [hostsModule]);
    __setAuthIdentityForTests({ spaceId: "space-1", userId: "user-1" });
    try {
      const response = await app.inject({ method: "GET", url: "/api/v1/hosts/subscription-usage" });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().items.find((item: { account: unknown }) => item.account).connections).toHaveLength(2);
      __setAuthIdentityForTests({ spaceId: "space-1", userId: "non-owner" });
      const hidden = await app.inject({ method: "GET", url: "/api/v1/hosts/subscription-usage" });
      expect(hidden.statusCode).toBe(200);
      expect(hidden.json()).toEqual({ items: [], unsupported: [] });
    } finally { __setAuthIdentityForTests(null); await app.close(); }
  });
});

describe("an unreadable refresh against a readable reading (real Postgres)", () => {
  const account = { provider: "anthropic" as const, product: "claude" as const, account_id: "a".repeat(64), organization_id: "b".repeat(64) };
  const reading = { available: true, account, session_pct: 90, session_resets: null, week_pct: 40, week_resets: null, error: null };
  const unreadable = (error: string, extra: Record<string, unknown> = {}) => ({ available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error, ...extra });
  const measured = new Date(Date.now() - 10 * 60_000).toISOString();
  async function seedReading() {
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: reading }));
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1, quota_json=jsonb_set(quota_json,'{window_checked_at}',$2::jsonb) WHERE host_id='host-1'`, [measured, JSON.stringify({ session: measured, week: measured })]);
  }
  const claudePool = async () => (await readSubscriptionQuotaPools(db.pool, "user-1", true)).find(pool => pool.connections.some(c => c.runtime_key === "claude_code"));

  it("keeps the reading, account pool and measurement clock through transient failures including Claude renewal", async ctx => {
    if (!db.available) return ctx.skip();
    await seedReading();
    for (const error of [
      "This host is offline.",
      "This host did not answer in time.",
      "Claude usage API returned HTTP 503.",
      "Claude usage updates the next time Claude runs.",
      "Claude usage will be available after Claude Code renews this login on the host.",
      "Claude credentials could not be read. Retry in a moment.",
    ]) {
      const row = await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: unreadable(error) }));
      expect(row.quota).toMatchObject({ available: true, session_pct: 90, account, error });
      expect(row.checked_at).toBe(measured);
      const pool = await claudePool();
      expect(pool?.account).toEqual(account);
      expect(pool?.windows.find(w => w.id === "session")).toMatchObject({ used_pct: 90, checked_at: measured });
      expect(pool?.connections[0]?.error).toBe(error);
    }
    // A later readable probe clears the failure and advances the clock.
    const fresh = await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: { ...reading, session_pct: 91 } }));
    expect(fresh.quota.error).toBeNull();
    expect(Date.parse(fresh.checked_at)).toBeGreaterThan(Date.parse(measured));
  });

  it("still lets the admission gate see the reading after a page refresh timed out", async ctx => {
    if (!db.available) return ctx.skip();
    await seedReading();
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: unreadable("This host did not answer in time.") }));
    // The gate's own probe goes through the shared registry, where host-1 has no socket: "offline".
    const gate = await liveQuotaSource(db.pool, { probeDeadlineMs: 2_000 }).read(db.pool, { host_id: "host-1", host_name: "Server", runtime_key: "claude_code", installation: "own" });
    expect(gate.window).toMatchObject({ utilization: 90 });
    expect(gate.checked_at).toBe(measured);
  });

  it("ends the reading on logout, expiry, lost permission, a removed copy or a login change", async ctx => {
    if (!db.available) return ctx.skip();
    for (const answer of [
      unreadable("Log in to Claude Code on this host before reading usage."),
      unreadable("This copy's Claude login has expired; log in again."),
      unreadable("This copy's Claude login cannot read usage (missing user:profile scope)."),
      unreadable("Claude usage API returned HTTP 403."),
      unreadable("This host does not have claude_code own installed."),
      unreadable("The Claude login changed during this check. Refresh usage again.", { account: null }),
    ]) {
      await seedReading();
      const row = await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: answer }));
      expect(row.quota).toMatchObject({ available: false, error: answer.error });
      const pool = await claudePool();
      expect(pool?.account).toBeNull();
      expect(pool?.windows).toEqual([]);
    }
  });

  it("classifies only login, entitlement and installation answers as ending a reading", () => {
    expect(usageFailureEndsReading({ error: "Antigravity CLI did not report measured quota before the check ended. Login status does not establish remaining capacity." })).toBe(false);
    expect(usageFailureEndsReading({ error: "x86_64 is being upgraded on this host; retry in a moment." })).toBe(false);
    expect(usageFailureEndsReading({ error: "Claude usage API returned HTTP 429." })).toBe(false);
    expect(usageFailureEndsReading({ error: "Log in to this Antigravity CLI copy before reading usage." })).toBe(true);
    expect(usageFailureEndsReading({ error: "Claude usage API returned HTTP 401." })).toBe(true);
    expect(usageFailureEndsReading({ error: "anything", account: null })).toBe(true);
  });

  it("joins concurrent refreshes of one copy into one probe, and starts a new one after a login change", async ctx => {
    if (!db.available) return ctx.skip();
    let probes = 0;
    const answers: ((value: typeof reading) => void)[] = [];
    const slow = { requestUsageProbe: () => { probes += 1; return new Promise(resolve => { answers.push(resolve); }); } } as unknown as HostConnectionRegistry;
    const first = refreshHostUsage(db.pool, "host-1", "claude_code", "own", slow);
    const second = refreshHostUsage(db.pool, "host-1", "claude_code", "own", slow);
    expect(second).toBe(first);
    expect(probes).toBe(1);
    answers[0]!(reading);
    expect((await second).quota.session_pct).toBe(90);
    // Settled: the next refresh asks again.
    const third = refreshHostUsage(db.pool, "host-1", "claude_code", "own", slow);
    expect(probes).toBe(2);
    await invalidateHostUsage(db.pool, "host-1", "claude_code", "own");
    const afterLogin = refreshHostUsage(db.pool, "host-1", "claude_code", "own", slow);
    expect(afterLogin).not.toBe(third);
    expect(probes).toBe(3);
    answers[1]!(reading); answers[2]!({ ...reading, session_pct: 12 });
    await expect(third).rejects.toMatchObject({ statusCode: 409 });
    expect((await afterLogin).quota.session_pct).toBe(12);
  });
});

describe("host runtime change log (real Postgres)", () => {
  it("records what changed, newest first, with the host it changed on", async (ctx) => {
    if (!db.available) return ctx.skip();
    await recordHostRuntimeChange(db.pool, {
      hostId: "host-1", runtimeKey: "codex_cli", action: "install",
      fromVersion: null, toVersion: "1.0.0", actorUserId: "user-1",
    });
    await recordHostRuntimeChange(db.pool, {
      hostId: "host-1", runtimeKey: "codex_cli", action: "upgrade",
      fromVersion: "1.0.0", toVersion: "2.0.0", actorUserId: "user-1",
    });
    await recordHostRuntimeChange(db.pool, {
      hostId: "host-1", runtimeKey: "codex_cli", action: "rollback",
      fromVersion: "2.0.0", toVersion: "1.0.0", actorUserId: null,
    });

    const changes = await listHostRuntimeChanges(db.pool, "user-1");

    expect(changes.map((change) => change.action)).toEqual(["rollback", "upgrade", "install"]);
    expect(changes[0]).toMatchObject({ host_name: "Server", from_version: "2.0.0", to_version: "1.0.0" });
  });

  it("keeps the record when the person who made the change is gone", async (ctx) => {
    if (!db.available) return ctx.skip();
    await recordHostRuntimeChange(db.pool, {
      hostId: "host-1", runtimeKey: "claude_code", action: "upgrade",
      fromVersion: "1.0.0", toVersion: "2.0.0", actorUserId: "user-1",
    });
    await db.pool.query("DELETE FROM users WHERE id = 'user-1'");

    // The point of the log is answering "since when" long after the fact.
    const [change] = await listHostRuntimeChanges(db.pool, "user-1");
    expect(change).toMatchObject({ runtime_key: "claude_code", actor_user_id: null });
  });

  it("goes with the host it belongs to", async (ctx) => {
    if (!db.available) return ctx.skip();
    await recordHostRuntimeChange(db.pool, {
      hostId: "host-1", runtimeKey: "claude_code", action: "install",
      fromVersion: null, toVersion: "1.0.0", actorUserId: null,
    });
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({}));
    await db.pool.query("DELETE FROM hosts WHERE id = 'host-1'");

    expect(await listHostRuntimeChanges(db.pool, "user-1")).toEqual([]);
    expect(await readHostUsage(db.pool, "host-1")).toEqual([]);
  });
});

describe("a probe that outlives its answer or its authority (real Postgres)", () => {
  const account = { provider: "anthropic" as const, product: "claude" as const, account_id: "a".repeat(64), organization_id: "b".repeat(64) };
  const reading = { available: true, account, account_display: { email: "owner@vendor.invalid" }, session_pct: 90, session_resets: null, week_pct: 40, week_resets: null, error: null };
  const unreadable = (error: string) => ({ available: false, session_pct: null, session_resets: null, week_pct: null, week_resets: null, error });
  const login = { host_id: "host-1", host_name: "Server", runtime_key: "claude_code", installation: "own" };
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  async function seedStaleReading() {
    await refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: reading }));
    await db.pool.query(`UPDATE host_runtime_usage SET checked_at=$1 WHERE host_id='host-1'`, [stale]);
  }
  /** A probe through the shared registry (the gate's and the route's) that answers when told. */
  function slowSharedProbe() {
    let answer: ((value: unknown) => void) | undefined;
    const spy = vi.spyOn(sharedHostConnectionRegistry, "requestUsageProbe").mockImplementation(() => new Promise(resolve => { answer = resolve as (value: unknown) => void; }) as never);
    return { spy, answered: async (value: unknown) => { await vi.waitFor(() => expect(answer).toBeDefined()); answer!(value); } };
  }
  afterEach(() => { vi.restoreAllMocks(); });

  it("drops the old number when the gate's own stale probe finds the login gone", async ctx => {
    if (!db.available) return ctx.skip();
    for (const error of ["Log in to Claude Code on this host before reading usage.", "Claude usage API returned HTTP 403."]) {
      await seedStaleReading();
      vi.spyOn(sharedHostConnectionRegistry, "requestUsageProbe").mockResolvedValue(unreadable(error) as never);
      const gate = await liveQuotaSource(db.pool, { probeDeadlineMs: 2_000 }).read(db.pool, login);
      expect(gate.window, error).toBeNull();
      vi.restoreAllMocks();
    }
  });

  it("keeps the readable number when the gate's own probe fails transiently", async ctx => {
    if (!db.available) return ctx.skip();
    await seedStaleReading();
    vi.spyOn(sharedHostConnectionRegistry, "requestUsageProbe").mockResolvedValue(unreadable("Claude usage API returned HTTP 503.") as never);
    const gate = await liveQuotaSource(db.pool, { probeDeadlineMs: 2_000 }).read(db.pool, login);
    expect(gate.window).toMatchObject({ utilization: 90 });
    expect(gate.checked_at).toBe(stale);
  });

  it("reads the invalidated cache when a login change supersedes the gate's probe", async ctx => {
    if (!db.available) return ctx.skip();
    await seedStaleReading();
    const probe = slowSharedProbe();
    const gate = liveQuotaSource(db.pool, { probeDeadlineMs: 5_000 }).read(db.pool, login);
    await vi.waitFor(() => expect(probe.spy).toHaveBeenCalled());
    await invalidateHostUsage(db.pool, "host-1", "claude_code", "own");
    await probe.answered({ ...reading, session_pct: 95 });
    expect((await gate).window).toBeNull();
  });

  it("does not write a probe that finishes after its host was revoked", async ctx => {
    if (!db.available) return ctx.skip();
    await seedStaleReading();
    const probe = slowSharedProbe();
    const pending = refreshHostUsage(db.pool, "host-1", "claude_code", "own");
    await vi.waitFor(() => expect(probe.spy).toHaveBeenCalled());
    await db.pool.query("UPDATE hosts SET status='revoked' WHERE id='host-1'");
    await probe.answered({ ...reading, session_pct: 12 });
    await expect(pending).rejects.toMatchObject({ statusCode: 404 });
    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row?.quota.session_pct).toBe(90);
  });

  // The two real interleavings around the cache write's host check: a revoke
  // that is in flight when the check runs, and one that starts after it.
  it("does not write when a revoke is uncommitted while the write checks the host", async ctx => {
    if (!db.available) return ctx.skip();
    await seedStaleReading();
    // Outside the file's three-connection pool, which the write and the lock check need.
    const revoker = new Client({ connectionString: db.connectionUri });
    await revoker.connect();
    try {
      await revoker.query("BEGIN");
      await revoker.query("UPDATE hosts SET status='revoked' WHERE id='host-1'");
      let settled = false;
      const pending = refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: { ...reading, session_pct: 12 } }));
      pending.then(() => { settled = true; }, () => { settled = true; });
      await waitForLockWaiter(db.pool, { settled: () => settled });
      expect(settled, "the write waits on the revoking transaction").toBe(false);
      await revoker.query("COMMIT");
      await expect(pending).rejects.toMatchObject({ statusCode: 404 });
    } finally { await revoker.query("ROLLBACK").catch(() => undefined); await revoker.end(); }
    const [row] = await readHostUsage(db.pool, "host-1");
    expect(row?.quota.session_pct).toBe(90);
  });

  it("makes a revoke wait until a write that passed the host check has committed", async ctx => {
    if (!db.available) return ctx.skip();
    await seedStaleReading();
    // Hold the cache row so the write stops after its host check, inside its transaction.
    const blocker = new Client({ connectionString: db.connectionUri });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM host_runtime_usage WHERE host_id='host-1' FOR UPDATE");
      const write = refreshHostUsage(db.pool, "host-1", "claude_code", "own", registry({ claude_code: { ...reading, session_pct: 12 } }));
      await waitForLockWaiter(db.pool);
      let revoked = false;
      const revoke = db.pool.query("UPDATE hosts SET status='revoked' WHERE id='host-1'").then(() => { revoked = true; });
      await waitForLockWaiter(db.pool, { waiters: 2, settled: () => revoked });
      expect(revoked, "the revoke waits for the checked write").toBe(false);
      await blocker.query("COMMIT");
      await expect(write).resolves.toMatchObject({ quota: { session_pct: 12 } });
      await revoke;
    } finally { await blocker.query("ROLLBACK").catch(() => undefined); await blocker.end(); }
    expect((await db.pool.query("SELECT status FROM hosts WHERE id='host-1'")).rows[0].status).toBe("revoked");
  });

  describe("the refresh command authorizes again after the probe", () => {
    /** The probe is a durable Host command; its reading is released only by the status read. */
    async function withApp(run: (app: ReturnType<typeof buildModuleServer>, commands: ReturnType<typeof hostCommandHarness>) => Promise<void>) {
      const email = (await db.pool.query<{ email: string }>("SELECT email FROM users WHERE id='user-1'")).rows[0]!.email;
      const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, INSTANCE_ADMIN_EMAIL: email });
      await resetTables(db.pool, ["host_command_intents", "jobs", "space_memberships", "spaces"], { cascade: true });
      await seedHostCommandSpace(db.pool, "space-1", [{ user: "user-1" }]);
      const app = buildModuleServer(config, [hostsModule]);
      vi.spyOn(sharedHostConnectionRegistry, "isOnline").mockReturnValue(true);
      __setAuthIdentityForTests({ spaceId: "space-1", userId: "user-1" });
      try { await run(app, hostCommandHarness(db.pool, config)); } finally { __setAuthIdentityForTests(null); await app.close(); }
    }
    const url = "/api/v1/hosts/host-1/installations/claude_code/own/usage";

    it("returns the reading to a caller who still holds the host", async ctx => {
      if (!db.available) return ctx.skip();
      await withApp(async (app, commands) => {
        const probe = vi.spyOn(sharedHostConnectionRegistry, "requestUsageProbe").mockResolvedValue(reading as never);
        const { status } = await commands.run(app, { method: "POST", url }, "host-1");
        expect(status).toMatchObject({ status: "succeeded", kind: "runtime_usage_refresh" });
        expect((status.result as { quota: { account_display: { email: string } } }).quota.account_display.email).toBe("owner@vendor.invalid");
        expect(probe.mock.lastCall?.[1].force).toBe(true);
        await commands.run(app, { method: "POST", url, payload: { force: false } }, "host-1");
        expect(probe.mock.lastCall?.[1].force).toBeUndefined();
      });
    });

    // The lost authority decides the outcome: needs_attention when the Host answered for someone who may no
    // longer receive it; failed when the probe's own cache write refuses a revoked Host and nothing was read.
    for (const [name, change, status, recorded] of [
      ["the instance admin role", "UPDATE users SET email='demoted@test.invalid' WHERE id='user-1'", 404, "needs_attention"],
      ["the account", "UPDATE users SET status='disabled' WHERE id='user-1'", 404, "needs_attention"],
      ["the copy", `UPDATE hosts SET capabilities_json='{"installations":{}}'::jsonb WHERE id='host-1'`, 200, "needs_attention"],
      ["the host", "UPDATE hosts SET status='revoked' WHERE id='host-1'", 404, "failed"],
    ] as const) {
      it(`releases nothing of the account when ${name} is lost during the probe`, async ctx => {
        if (!db.available) return ctx.skip();
        await withApp(async (app, commands) => {
          const probe = slowSharedProbe();
          const accepted = await commands.submit(app, { method: "POST", url });
          expect(accepted.statusCode, accepted.body).toBe(202);
          const id = accepted.json().data.id as string;
          const running = commands.process();
          await vi.waitFor(() => expect(probe.spy).toHaveBeenCalled());
          await db.pool.query(change);
          await probe.answered(reading);
          await running;
          const read = await commands.status(app, "host-1", id);
          expect(read.statusCode, read.body).toBe(status);
          expect(read.body).not.toContain("owner@vendor.invalid");
          // Recorded as unproven for the person, never as a released reading.
          const row = (await db.pool.query<{ status: string; result_json: unknown }>("SELECT status, result_json FROM host_command_intents WHERE id = $1", [id])).rows[0]!;
          expect(row).toMatchObject({ status: recorded, result_json: null });
        });
      });
    }
  });
});


it('projects Agent membership and refresh visibility through canonical Host authority',async()=>{
 const space=randomUUID(),owner=randomUUID(),project=randomUUID(),admin=randomUUID();
 await seedSpaceOwnerProject(db.pool,{space,owner,project});
 await db.pool.query("UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2",[space,owner]);
 await seedSpaceMember(db.pool,{space,user:admin});
 await db.pool.query("UPDATE users SET email='instance@test.invalid' WHERE id=$1",[admin]);
 const config={...loadConfig({SERVER_DATABASE_URL:db.connectionUri}),instanceAdminEmail:'instance@test.invalid'};
 const room=(await db.pool.query('SELECT id FROM rooms WHERE project_id=$1',[project])).rows[0].id;
 const session=await new PgSessionRepository(db.pool).createRoomConversation({space_id:space,room_id:room,project_id:project,project_folder_id:null,title:'Usage',metadata:{}});
 const agents:string[]=[];
 for(const provider of [false,false,true]){
   const agent=randomUUID(),run=randomUUID();agents.push(agent);
   await seedRun(db.pool,{id:run,space,owner,agent,version:randomUUID()});
   if(provider)await db.pool.query(`UPDATE runs SET model_override_json=$2::jsonb WHERE id=$1`,[run,JSON.stringify({conversation_backend:{model_provider_id:'provider-api'}})]);
   await db.pool.query(`INSERT INTO host_threads(id,space_id,execution_host_id,workspace_mode,session_id,agent_id,container_kind,runtime_key,runtime_installation,last_run_id,status,created_by_user_id,created_at,updated_at) VALUES($1,$2,'host-1','managed',$3,$4,'conversation','claude_code','own',$5,'active',$6,now(),now())`,[randomUUID(),space,session.id,agent,run,owner]);
 }
 const regular=await conversationQuota(db.pool,space,session.id,owner,config);
 expect(regular.logins).toHaveLength(1);
 expect(regular.logins[0].agent_ids?.sort()).toEqual(agents.slice(0,2).sort());
 expect(regular.logins[0].refresh_target).toBeUndefined();
 expect(await canManageHost(db.pool,config,'host-1',owner,{allowBuiltin:true})).toBe(false);
 await expect(lockManagedHost(db.pool,config,'host-1',owner,{allowBuiltin:true})).rejects.toThrow('Host not found');
 const privileged=await conversationQuota(db.pool,space,session.id,admin,config);
 expect(privileged.logins[0].refresh_target?.host_id).toBe('host-1');
 expect(await canManageHost(db.pool,config,'host-1',admin,{allowBuiltin:true})).toBe(true);
 await db.pool.query("UPDATE hosts SET status='revoked' WHERE id='host-1'");
 expect((await conversationQuota(db.pool,space,session.id,admin,config)).logins[0].refresh_target).toBeUndefined();
});

it("projects all independent Antigravity buckets for display without changing admission meters", async ctx => {
  if (!db.available) return ctx.skip();
  const measured=new Date().toISOString(), older=new Date(Date.now()-60000).toISOString();
  const windows=[
    {id:'gemini-weekly',label:'Gemini weekly',scope:'family',used_pct:0,resets:null},
    {id:'3p-weekly',label:'Claude / GPT weekly',scope:'family',used_pct:91,resets:null},
    {id:'new-family',label:'New family',scope:'family',used_pct:null,resets:null},
  ];
  await db.pool.query(`INSERT INTO host_runtime_usage (host_id,runtime_key,installation,quota_json,checked_at) VALUES ('host-1','acp_antigravity_acp','own',$1::jsonb,$2)`,[JSON.stringify({available:true,session_pct:99,session_resets:null,week_pct:null,week_resets:null,error:null,account:{provider:'google',product:'antigravity',account_id:'a'.repeat(64),organization_id:null},windows,window_checked_at:{'3p-weekly':older}}),measured]);
  const reading=await cachedLoginReading(db.pool,{host_id:'host-1',host_name:'Server',runtime_key:'acp_antigravity_acp',installation:'own'},{spaceId:'s',sessionId:'c'});
  expect(reading.window).toBeNull();expect(reading.windows).toEqual([]);
  expect(reading.display_windows).toEqual([
    {id:'gemini-weekly',label:'Gemini weekly',group:'native',utilization:0,resets:null,checked_at:measured},
    {id:'3p-weekly',label:'Claude / GPT weekly',group:'third_party',utilization:91,resets:null,checked_at:older},
    {id:'new-family',label:'New family',group:'other',utilization:null,resets:null,checked_at:measured},
  ]);
});
