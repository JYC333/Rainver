import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { OfficialPluginDescriptor, OfficialPluginSpacesEffectiveResponse } from "@rainver/protocol";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { pluginsModule } from "../src/modules/plugins/index.js";
import { registerOperationDescriptors } from "../src/modules/plugins/registry.js";
import { pluginRepository } from "../src/modules/plugins/repository.js";
import { pluginServiceFor } from "../src/modules/plugins/service.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real-Postgres coverage for the plugin state of every Space a person is in, read at once: what each Space's own read
// answers, for the person's current memberships only, whichever Space is browsed, in a fixed number of statements.

const db = useTestDatabase(import.meta.filename);
const first = randomUUID(), second = randomUUID(), foreign = randomUUID(), me = randomUUID(), other = randomUUID();
const descriptor = (id: string, scope: "space" | "user"): OfficialPluginDescriptor => ({
  operation_api: 1, id, name: id, description: "Fixture", version: "1.0.0", category: "personal", default_enabled: false, default_visible: true, scope,
  lifecycle_status: "available", frontend_entries: [], backend_feature_ids: [],
  permissions: { creates_activity: false, can_propose_memory: false, can_contribute_context: "never", uses_ai: false, uses_scheduler: false }, settings_defaults: { tone: "plain" },
});
let app: FastifyInstance, config: ServerConfig;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["official_plugin_events", "official_plugin_enablements", "plugin_installs", "spaces", "users"], { cascade: true });
  await db.pool.query(`INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'A','team',now(),now()),($2,'B','team',now(),now()),($3,'C','team',now(),now())`, [first, second, foreign]);
  for (const user of [me, other]) await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1,'P','active',$2,'system',now(),now())`, [user, `${user}@test.invalid`]);
  for (const [space, user] of [[first, me], [second, me], [foreign, other], [first, other]]) {
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), space, user]);
  }
  config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  registerOperationDescriptors(config, [descriptor("shared_probe", "space"), descriptor("own_probe", "user")], [], new Map([["shared_probe", "c"], ["own_probe", "c"]]));
  for (const pluginId of ["shared_probe", "own_probe"]) {
    await pluginRepository.upsertInstall(db.pool, { pluginId, installedVersion: "1.0.0", source: "official", actorUserId: other, manifest: { id: pluginId, operation_api: 1, operation_contract: "c" } });
  }
  const service = pluginServiceFor(config);
  await service.enablePlugin(db.pool, "shared_probe", second, me, { settings: { tone: "warm" } });
  await service.enablePlugin(db.pool, "shared_probe", foreign, other, {});
  await service.enablePlugin(db.pool, "own_probe", first, me, {});
  // The browsed Space is one the person has no part in: it must change nothing.
  __setAuthIdentityForTests({ spaceId: foreign, userId: me });
  app = buildModuleServer(config, [pluginsModule]);
});
afterEach(async () => { __setAuthIdentityForTests(null); await app?.close(); });

const read = async (): Promise<Record<string, unknown>> => {
  const response = await app.inject({ method: "GET", url: "/api/v1/me/plugins/effective", headers: { "x-rainver-space-id": foreign } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toContain("no-store");
  return Object.fromEntries((response.json() as OfficialPluginSpacesEffectiveResponse).spaces.map(space => [space.space_id, space.plugins]));
};
const oneByOne = async (...spaces: string[]) => JSON.parse(JSON.stringify(Object.fromEntries(await Promise.all(spaces.map(async space =>
  [space, await pluginServiceFor(config).getEffectiveMap(db.pool, space, me)])))));

describe("a person's plugin state over every Space", () => {
  it("answers for each Space what its own read answers, and never names one the person is not in", async () => {
    const all = await read();
    expect(all).toEqual(await oneByOne(first, second));
    expect(all).toMatchObject({
      [first]: { shared_probe: { enabled: false }, own_probe: { enabled: true } },
      [second]: { shared_probe: { enabled: true, settings: { tone: "warm" } }, own_probe: { enabled: true } },
    });
    __setAuthIdentityForTests({ spaceId: first, userId: other });
    expect(await read()).toMatchObject({ [first]: { own_probe: { enabled: false } }, [foreign]: { shared_probe: { enabled: true } } });
  });

  it("follows memberships as they end and begin", async () => {
    await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`, [second, me]);
    expect(await read()).toEqual(await oneByOne(first));
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'member','active',now(),now())`, [randomUUID(), foreign, me]);
    expect(Object.keys(await read()).sort()).toEqual([first, foreign].sort());
    await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE user_id=$1`, [me]);
    expect(await read()).toEqual({});
  });

  it("asks the database the same number of questions however many Spaces there are", async () => {
    const statements = async () => {
      let count = 0;
      const counting = { query: (sql: string, params?: unknown[]) => { count += 1; return db.pool.query(sql, params); } };
      await pluginServiceFor(config).getEffectiveMaps(counting as never, me);
      return count;
    };
    const two = await statements();
    for (let i = 0; i < 6; i++) {
      const space = randomUUID();
      await db.pool.query(`INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'More','team',now(),now())`, [space]);
      await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'member','active',now(),now())`, [randomUUID(), space, me]);
    }
    expect(await statements()).toBe(two);
  });
});
