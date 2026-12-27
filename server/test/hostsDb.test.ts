import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { PgHostRepository } from "../src/modules/hosts/repository.js";
import { PgWorkspaceLocationRepository } from "../src/modules/projectFolders/workspaceLocations.js";
import { copyAuthChangedAt, withCopyAuthChangeWatermarks } from "../src/modules/sessions/observedSessionOptions.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";

// Real-Postgres coverage for ADR 0016's hosts model: the seeded server host
// bootstrap, pairing-code issuance/exchange (a pending host row doubling as
// the pairing credential), heartbeat/staleness, and owner-scoped visibility.

const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";


const db = useTestDatabase(import.meta.filename);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["hosts", "users"], { cascade: true });
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ($1, 'Owner', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system'), ($2, 'Other', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
    [OWNER, OTHER_USER],
  );
});

describe("hosts repository", () => {
  it("bootstraps exactly one server host, idempotently", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const first = await repo.ensureServerHostId();
    const second = await repo.ensureServerHostId();
    expect(first).toBe(second);
    const rows = await db.pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM hosts WHERE kind = 'server'`);
    expect(rows.rows[0]?.count).toBe("1");
  });

  it("rejects a second server host at the database level", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    await repo.ensureServerHostId();
    await expect(
      db.pool.query(
        `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, created_at, updated_at)
         VALUES ($1, NULL, (SELECT machine_id FROM hosts WHERE kind = 'server' LIMIT 1), 'server-2', 'server', 'server', 'online', now(), now())`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23505" });
  });

  it("issues a pairing code and completes registration into a bearer token", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const issued = await repo.issuePairingCode(OWNER, "Desktop");
    if ("statusCode" in issued) throw new Error("expected success");
    expect(issued.pairing_code).toMatch(/^[0-9A-HJKMNP-TV-Z]{13}$/);

    const registered = await repo.registerViaPairingCode(issued.pairing_code, {
      platform: "linux",
      arch: "x64",
      daemon_version: "0.1.0",
      capabilities_json: { runtimes: ["codex"] },
    });
    if ("statusCode" in registered) throw new Error("expected success");
    expect(registered.host_id).toBe(issued.host_id);
    expect(registered.name).toBe("Desktop");

    // The pairing code itself no longer authenticates once registration is complete.
    const reuse = await repo.registerViaPairingCode(issued.pairing_code, {});
    expect("statusCode" in reuse && reuse.statusCode).toBe(401);

    const authenticated = await repo.authenticate(registered.token);
    expect(authenticated?.id).toBe(issued.host_id);
    expect(authenticated?.platform).toBe("linux");
  });

  it("rejects an expired or unknown pairing code", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const bogus = await repo.registerViaPairingCode("not-a-real-code", {});
    expect("statusCode" in bogus && bogus.statusCode).toBe(401);
  });

  it("never authenticates a pending pairing code as a bearer token", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const issued = await repo.issuePairingCode(OWNER, "Unexchanged");
    if ("statusCode" in issued) throw new Error("expected success");
    // The pairing code shares the token_hash column with the real bearer
    // token — presenting the raw code before /register runs must not
    // authenticate as if it were the token.
    expect(await repo.authenticate(issued.pairing_code)).toBeNull();
  });

  it("lets only one of two concurrent exchanges of the same pairing code succeed", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const issued = await repo.issuePairingCode(OWNER, "Raced");
    if ("statusCode" in issued) throw new Error("expected success");
    const [first, second] = await Promise.all([
      repo.registerViaPairingCode(issued.pairing_code, {}),
      repo.registerViaPairingCode(issued.pairing_code, {}),
    ]);
    const results = [first, second];
    const succeeded = results.filter((r) => !("statusCode" in r));
    const failed = results.filter((r) => "statusCode" in r);
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as { statusCode: number }).statusCode).toBe(401);
    // The winner's token is the one actually persisted.
    const winnerToken = (succeeded[0] as { token: string }).token;
    expect(await repo.authenticate(winnerToken)).not.toBeNull();
  });

  it("enforces one name per owner but allows the same name across different owners", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const first = await repo.issuePairingCode(OWNER, "Laptop");
    expect("statusCode" in first).toBe(false);
    const duplicate = await repo.issuePairingCode(OWNER, "Laptop");
    expect("statusCode" in duplicate && duplicate.statusCode).toBe(409);
    const otherOwnerSameName = await repo.issuePairingCode(OTHER_USER, "Laptop");
    expect("statusCode" in otherOwnerSameName).toBe(false);
  });

  it("reports heartbeat staleness without a background sweep", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const issued = await repo.issuePairingCode(OWNER, "Stale Box");
    if ("statusCode" in issued) throw new Error("expected success");
    const registered = await repo.registerViaPairingCode(issued.pairing_code, {});
    if ("statusCode" in registered) throw new Error("expected success");
    await repo.recordHeartbeat(registered.host_id, {});
    const fresh = await repo.listVisibleTo(OWNER);
    const freshHost = fresh.find((h) => h.id === registered.host_id);
    expect(freshHost?.status).toBe("online");

    // Backdate the heartbeat past the staleness window instead of sleeping in the test.
    await db.pool.query(`UPDATE hosts SET last_heartbeat_at = now() - interval '5 minutes' WHERE id = $1`, [registered.host_id]);
    const stale = await repo.listVisibleTo(OWNER);
    const staleHost = stale.find((h) => h.id === registered.host_id);
    expect(staleHost?.status).toBe("offline");
    expect(await repo.recordLiveness(registered.host_id)).toBe(true);
    expect((await repo.listVisibleTo(OWNER)).find(host => host.id === registered.host_id)?.status).toBe("online");
  });

  // The built-in host is a daemon connection. Do not report it permanently
  // `online`: that hides the instance's own execution host being down.
  it("reports the built-in host offline until its daemon has connected", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const serverHostId = await repo.ensureServerHostId();

    const visible = await repo.listVisibleTo(OWNER);
    const serverHost = visible.find((h) => h.id === serverHostId);
    expect(serverHost).toMatchObject({ kind: "server", status: "offline", last_heartbeat_at: null });
  });

  it("issues the built-in host a bearer token its published credential authenticates with", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const serverHostId = await repo.ensureServerHostId();

    const token = await repo.rotateBuiltinHostToken(serverHostId);
    expect(await repo.builtinHostTokenMatches(serverHostId, token)).toBe(true);
    // The daemon authenticates over the same WebSocket every host uses; there
    // is no second protocol for the built-in one.
    expect((await repo.authenticate(token))?.id).toBe(serverHostId);

    // Rotation is what happens when the published copy is lost — the server
    // stores only a hash, so re-publishing necessarily means a new token, and
    // the old one must stop working at once.
    const rotated = await repo.rotateBuiltinHostToken(serverHostId);
    expect(rotated).not.toBe(token);
    expect(await repo.builtinHostTokenMatches(serverHostId, token)).toBe(false);
    expect(await repo.authenticate(token)).toBeNull();
  });

  it("scopes visibility to the server host plus the caller's own remote hosts", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const serverHostId = await repo.ensureServerHostId();
    const mine = await repo.issuePairingCode(OWNER, "Mine");
    if ("statusCode" in mine) throw new Error("expected success");
    const theirs = await repo.issuePairingCode(OTHER_USER, "Theirs");
    if ("statusCode" in theirs) throw new Error("expected success");

    const visible = await repo.listVisibleTo(OWNER);
    const ids = visible.map((h) => h.id);
    expect(ids).toContain(serverHostId);
    expect(ids).toContain(mine.host_id);
    expect(ids).not.toContain(theirs.host_id);
  });

  it("revokes only a host the caller owns, and a revoked host cannot authenticate again", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const repo = new PgHostRepository(db.pool);
    const issued = await repo.issuePairingCode(OWNER, "ToRevoke");
    if ("statusCode" in issued) throw new Error("expected success");
    const registered = await repo.registerViaPairingCode(issued.pairing_code, {});
    if ("statusCode" in registered) throw new Error("expected success");

    const wrongOwner = await repo.revoke(OTHER_USER, registered.host_id);
    expect(wrongOwner).toBe(false);
    expect(await repo.authenticate(registered.token)).not.toBeNull();

    const revoked = await repo.revoke(OWNER, registered.host_id);
    expect(revoked).toBe(true);
    expect(await repo.recordLiveness(registered.host_id)).toBe(false);
    expect(await repo.authenticate(registered.token)).toBeNull();
  });

  it("rejects a remote host row with no owner and a server host row with an owner at the database level", async (ctx) => {
    if (!db.available || !db.pool) return ctx.skip();
    const machineId = randomUUID();
    await db.pool.query(
      `INSERT INTO machines (id, owner_user_id, display_name, device_kind, created_at, updated_at)
       VALUES ($1, NULL, 'Validation machine', 'desktop', now(), now())`,
      [machineId],
    );
    await expect(
      db.pool.query(
        `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, created_at, updated_at)
         VALUES ($1, NULL, $2, 'Orphan Remote', 'remote', 'linux_native', 'offline', now(), now())`,
        [randomUUID(), machineId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      db.pool.query(
        `INSERT INTO hosts (id, owner_user_id, machine_id, name, kind, environment_kind, status, created_at, updated_at)
         VALUES ($1, $2, $3, 'Owned Server', 'server', 'server', 'online', now(), now())`,
        [randomUUID(), OWNER, machineId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });
});

describe("a Host that reports what it reported before", () => {
  /** Large enough to be stored outside the row, as the report of a Host with a few runtimes is. */
  const capabilities = (versions = 60) => ({
    runtimes: ["git"], versions: { git: "git version 2.50" },
    installations: { codex_cli: Array.from({ length: versions }, (_, i) => ({ id: `managed:${i}`, version: String(i), logged_in: true, options: { config_options: [], note: randomUUID().repeat(5) } })) },
  });
  const directories = (count: number) => Array.from({ length: count }, () => ({ agent_id: randomUUID(), container_kind: "direct" as const, container_id: randomUUID(), archived_available: false }));
  async function paired() {
    const hosts = new PgHostRepository(db.pool), issued = await hosts.issuePairingCode(OWNER, "Desk");
    if ("statusCode" in issued) throw new Error("expected a pairing code");
    const registered = await hosts.registerViaPairingCode(issued.pairing_code, { platform: "linux", environment_kind: "linux_native", capabilities_json: {} });
    if ("statusCode" in registered) throw new Error("expected a Host");
    return { hosts, id: registered.host_id };
  }
  /** Where each large value is stored: another place means it was written again. */
  const stored = async (id: string) => (await db.pool.query<{ capabilities: string; workspaces: string; status: string; beat: string }>(
    `SELECT pg_column_toast_chunk_id(capabilities_json)::text AS capabilities, pg_column_toast_chunk_id(managed_workspaces_json)::text AS workspaces,
            status, last_heartbeat_at::text AS beat FROM hosts WHERE id=$1`, [id])).rows[0]!;

  it("is seen again, and its report is written only when something in it changed", async () => {
    const { hosts, id } = await paired(), report = capabilities(), workspaces = directories(80);
    const beat = (capabilities_json: Record<string, unknown>, managed_workspaces = workspaces) => hosts.recordHeartbeat(id, { capabilities_json, managed_workspaces, runtime_probes_applied: true });
    await beat(report);
    const first = await stored(id);
    expect([first.capabilities, first.workspaces]).toEqual([expect.any(String), expect.any(String)]);
    await db.pool.query("UPDATE hosts SET status='offline', last_heartbeat_at = now() - interval '5 minutes' WHERE id=$1", [id]);
    // The same said in another order of its keys, and one that leaves both out.
    expect(await beat(Object.fromEntries(Object.entries(report).reverse()))).toBe(true);
    expect(await hosts.recordHeartbeat(id, {})).toBe(true);
    const again = await stored(id);
    expect(again).toMatchObject({ capabilities: first.capabilities, workspaces: first.workspaces, status: "online" });
    expect(Date.parse(again.beat)).toBeGreaterThan(Date.now() - 60_000);

    // A changed one of the two is written, and only that.
    const updated = capabilities(61);
    await beat(updated);
    const changed = await stored(id);
    expect(changed.capabilities).not.toBe(first.capabilities);
    expect(changed.workspaces).toBe(first.workspaces);
    expect((await hosts.getOwned(OWNER, id))!.capabilities_json).toMatchObject(updated);
    for (const next of [[...workspaces, ...directories(1)], workspaces.slice(1), []]) {
      await beat(updated, next);
      expect((await hosts.getOwned(OWNER, id))!.managed_workspaces_json).toEqual(next);
    }
    expect((await stored(id)).capabilities).toBe(changed.capabilities);
  });

  it("takes no report from a revoked Host", async () => {
    const { hosts, id } = await paired(), report = capabilities();
    await hosts.recordHeartbeat(id, { capabilities_json: report });
    await db.pool.query("UPDATE hosts SET last_heartbeat_at = '2026-01-01' WHERE id=$1", [id]);
    await hosts.revoke(OWNER, id);
    const row = () => db.pool.query("SELECT xmin::text, to_jsonb(hosts) AS row FROM hosts WHERE id=$1", [id]);
    const before = (await row()).rows;
    for (const again of [report, capabilities(3)]) expect(await hosts.recordHeartbeat(id, { capabilities_json: again })).toBe(false);
    expect((await row()).rows).toEqual(before);
  });

  it("does not move the login boundary of a copy that stays logged out, and moves it when the login returns", () => {
    const at = (minute: number) => `2026-12-20T00:0${minute}:00.000Z`;
    const report = (logged_in: boolean, session_available?: boolean) => ({ installations: { acp_cursor: [
      { id: "own", version: "1", logged_in, options: session_available === undefined ? null : { config_options: [], session_available } },
    ] } });
    const beats = (...states: Record<string, unknown>[]) => {
      let held: Record<string, unknown> = { installations: {} };
      return states.map((state, minute) => copyAuthChangedAt(held = withCopyAuthChangeWatermarks(state, held, false, at(minute)), "acp_cursor", "own"));
    };
    expect(beats(report(true), report(false), report(false), report(false), report(true), report(true))).toEqual([0, 1, 1, 1, 4, 4].map(at));
    expect(beats(report(true, true), report(true, false), report(true, false), report(true, true))).toEqual([0, 1, 1, 3].map(at));
    // One recorded without a boundary while it was logged out gets one.
    expect(copyAuthChangedAt(withCopyAuthChangeWatermarks(report(false), report(false), false, at(1)), "acp_cursor", "own")).toBe(at(1));
  });

  it("writes a Location only when it changed, or was last seen a while ago", async () => {
    const space = randomUUID(), project = randomUUID(), folder = randomUUID(), other = randomUUID();
    await db.pool.query("DELETE FROM users WHERE id=$1", [OWNER]);
    await seedSpaceOwnerProject(db.pool, { space, owner: OWNER, project });
    const { hosts, id } = await paired(), locations = new PgWorkspaceLocationRepository(db.pool), ids: string[] = [];
    for (const [index, projectFolderId] of [folder, other].entries()) {
      await db.pool.query(
        `INSERT INTO project_folders (id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES ($1,$2,$3,$4,'code','active',false,false,now(),now())`,
        [projectFolderId, space, project, `Folder ${index}`]);
      ids.push((await locations.create({ spaceId: space, projectFolderId, executionHostId: id, executionHostKind: "remote", displayPath: `/home/owner/${index}` })).id);
    }
    const beat = (heads: (string | null)[]) => hosts.recordHeartbeat(id, { workspace_reports: heads.flatMap((git_head, index) => git_head ? [{ location_id: ids[index]!, branch: "main", git_head, dirty: false, execution_ready: true }] : []) });
    const rows = async () => (await db.pool.query<{ version: string; git_head: string; ready: boolean; seen: boolean }>(
      "SELECT xmin::text AS version, git_head, execution_ready AS ready, last_seen_at > now() - interval '1 minute' AS seen FROM workspace_locations ORDER BY display_path")).rows;
    await beat(["a1", "b1"]);
    const first = await rows();
    expect(first).toMatchObject([{ git_head: "a1", ready: true, seen: true }, { git_head: "b1", ready: true, seen: true }]);
    await beat(["a1", "b1"]);
    expect(await rows()).toEqual(first);
    await beat(["a2", "b1"]);
    const moved = await rows();
    expect([moved[0]!.git_head, moved[1]]).toEqual(["a2", first[1]]);
    await beat(["a2", null]);
    expect(await rows()).toMatchObject([moved[0]!, { git_head: "b1", ready: false }]);
    await beat(["a2", "b1"]);
    expect(await rows()).toMatchObject([moved[0]!, { git_head: "b1", ready: true }]);
    await db.pool.query("UPDATE workspace_locations SET last_seen_at = now() - interval '6 minutes'");
    await beat(["a2", "b1"]);
    expect((await rows()).map(row => row.seen)).toEqual([true, true]);
  });
});
