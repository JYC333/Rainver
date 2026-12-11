import { UsageDashboardResponseSchema } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { usageModule } from "../src/modules/usage/index.js";
import { UsageService } from "../src/modules/usage/service.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { normalizeUsageObservation } from "../src/modules/usage/normalizer.js";
import { eventToOut, PgUsageRepository } from "../src/modules/usage/repository.js";
import type { OversightMode } from "../src/modules/access/contentAccessTypes.js";

const SPACE = "77777777-7777-4777-8777-777777777777";
const OWNER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MEMBER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ADMIN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OCCURRED_AT = new Date("2026-07-10T12:00:00.000Z");


const db = useTestDatabase(import.meta.filename);

afterEach(() => __setAuthIdentityForTests(null));

async function seed(mode: OversightMode): Promise<PgUsageRepository> {
  await resetTables(
    db.pool,
    ["content_access_grants", "token_usage_events", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  for (const id of [OWNER, MEMBER, ADMIN]) {
    await db.pool.query(
      `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
       VALUES ($1, 'User', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
      [id],
    );
  }
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, oversight_mode, created_at, updated_at)
     VALUES ($1, 'Usage Space', 'team', $2, $3, now(), now())`,
    [SPACE, OWNER, mode],
  );
  for (const [userId, role] of [[OWNER, "owner"], [MEMBER, "member"], [ADMIN, "admin"]] as const) {
    await db.pool.query(
      `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'active', now(), now())`,
      [randomUUID(), SPACE, userId, role],
    );
  }

  const repository = new PgUsageRepository(db.pool);
  const event = normalizeUsageObservation(
    {
      space_id: SPACE,
      event_type: "llm.generation",
      source_type: "local_run",
      execution_channel: "managed_api",
      provider_type: "openai",
      provider_usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
      idempotency_key: `oversight-${mode}`,
    },
    "instance-1",
    {
      owner_user_id: MEMBER,
      visibility: "private",
      access_level: "full",
      source_resource_type: null,
      source_resource_id: null,
      project_folder_id: null,
      project_id: null,
      grant_snapshots: [],
    },
    OCCURRED_AT,
  );
  await repository.appendEvent(event);
  return repository;
}

describe("usage oversight visibility", () => {
  it("reads the established instance identity without rewriting it and preserves totals beyond the last group", async (ctx) => {
    if (!db.available) return ctx.skip();
    const repository = await seed("none");
    const instance = await repository.getOrCreateInstanceId();
    const identityVersion = async () => (await db.pool.query("SELECT xmin::text AS version FROM instance_identity WHERE id='local'")).rows[0].version;
    const version = await identityVersion();
    expect(await repository.getOrCreateInstanceId()).toBe(instance);
    expect(await identityVersion()).toBe(version);
    const filters = { activeSpaceId: SPACE, userId: MEMBER, view: "mine" as const,
      from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" };
    const page = await repository.aggregate({ ...filters, limit: 5, offset: 40 });
    expect(page).toMatchObject({ items: [], total: 1, totals: { total_tokens: 12 } });
    const dimensions = await repository.dimensions(filters);
    expect(dimensions.execution_channels).toEqual([{ execution_channel: "managed_api", total_tokens: 12 }]);
    expect(dimensions.accuracies).toHaveLength(1);
    expect((await repository.dimensions({ ...filters, userId: ADMIN })).execution_channels).toEqual([]);
  });

  it("serves bounded dashboard panels with the same window, totals and disclosure as their individual routes", async ctx => {
    if (!db.available) return ctx.skip();
    const repository = await seed("summary");
    for (let index = 0; index < 26; index++) {
      await repository.appendEvent(normalizeUsageObservation({
        space_id: SPACE, event_type: "llm.generation", source_type: "local_run", execution_channel: "managed_api",
        dimensions: { cohort: `experiment-${index}` }, external_session_id: `session-${index}`,
        idempotency_key: `dashboard-${index}`, provider_usage: { prompt_tokens: 1, completion_tokens: 2 },
      }, "instance-1", {
        owner_user_id: MEMBER, visibility: "private", access_level: "full", source_resource_type: null,
        source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [],
      }, OCCURRED_AT));
    }
    let statements = 0;
    const measured = new UsageService(new PgUsageRepository({
      async query<Row>(sql: string, params?: readonly unknown[]) {
        statements++;
        const result = await db.pool.query(sql, [...(params ?? [])]);
        return { rows: result.rows as Row[], rowCount: result.rowCount };
      },
    }), db.pool);
    const input = { from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" };
    await measured.dashboard({spaceId:SPACE,userId:MEMBER}, input);
    expect(statements).toBe(7);
    statements = 0;
    await measured.dashboard({spaceId:SPACE,userId:MEMBER}, {...input,groupBy:"dimension:cohort"}, "cohort");
    expect(statements).toBe(7);
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [usageModule]);
    const window = { view: "all_visible", from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" };
    const read = async (path: string, options: Record<string,string> = {}) => {
      const response = await app.inject({ method: "GET", url: `/api/v1/usage/${path}`, query: { ...window, ...options } });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    try {
      __setAuthIdentityForTests({ spaceId: SPACE, userId: MEMBER });
      const grouped = { group_by: "dimension:cohort" };
      const data = await read("dashboard", { ...grouped, custom_dimension_key: "cohort", limit: "2" });
      UsageDashboardResponseSchema.parse(data);
      expect(data.summary).toEqual(await read("summary", { ...grouped, limit: "2" }));
      expect(data.dimension_summary).toEqual(await read("summary", { ...grouped, limit: "50" }));
      expect(data.sessions).toEqual(await read("sessions"));
      expect(data.subjects).toEqual(await read("subjects"));
      expect(data.events).toEqual((await read("events", { limit: "25" })).items);
      expect(data.events).toHaveLength(25);
      expect(data.budget_preview).toEqual(await read("budget-preview", { limit: "8" }));
      expect(data.timeseries).toEqual(await read("timeseries", grouped));
      expect(data.dimensions).toEqual(await read("dimensions"));
      __setAuthIdentityForTests({ spaceId: SPACE, userId: ADMIN });
      const restricted = (await read("dashboard"));
      expect(restricted).toMatchObject({ summary: { totals: { event_count: 27 }, items: [{group_key:"summary"}] },
        events: [], sessions: { total: 0 }, dimensions: { custom_dimension_keys: [] }, budget_preview: { items: [] }, dimension_summary: null });
      const invalid = await app.inject({ method: "GET", url: "/api/v1/usage/dashboard?custom_dimension_key=not%20valid" });
      expect(invalid.statusCode).toBe(422);
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
  });

  it("paginates tied usage groups and sessions consistently", async () => {
    if (!db.available) return;
    const repository = await seed("none");
    for (const name of ["session-c", "session-b", "session-a"]) {
      await repository.appendEvent(normalizeUsageObservation({
        space_id: SPACE, event_type: "llm.generation", source_type: "local_run", execution_channel: "managed_api",
        external_session_id: "shared-id", session_name: name, idempotency_key: name,
        provider_usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 },
      }, "instance-1", {
        owner_user_id: MEMBER, visibility: "private", access_level: "full", source_resource_type: null,
        source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [],
      }, OCCURRED_AT));
    }
    const filters = {
      activeSpaceId: SPACE, userId: MEMBER, view: "mine" as const, groupBy: "session" as const,
      from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z", limit: 2,
    };
    const first = await repository.aggregate({ ...filters, offset: 0 });
    const second = await repository.aggregate({ ...filters, offset: 2 });
    expect(first.total).toBe(4);
    expect(first.items.map(row => row.group_label)).toEqual(["session-a", "session-b"]);
    expect(second.items.map(row => row.group_label)).toEqual(["session-c", "Unknown session"]);

    const firstSessions = await repository.sessions({ ...filters, offset: 0 });
    const secondSessions = await repository.sessions({ ...filters, offset: 2 });
    expect(firstSessions.total).toBe(4);
    expect(firstSessions.items.map(row => row.session_name)).toEqual(["session-a", "session-b"]);
    expect(secondSessions.items.map(row => row.session_name)).toEqual(["session-c", null]);
  });

  it("counts known model calls separately from legacy and new CLI aggregates", async () => {
    if (!db.available) return;
    const repository = await seed("none");
    for (const [key, calls] of [["unknown", undefined], ["known", 21], ["legacy", undefined]] as const) {
      const event = normalizeUsageObservation({
        space_id: SPACE, event_type: "llm.generation", source_type: "local_run", execution_channel: "local_cli",
        request_count: calls, usage_details: { input: 42, input_cache_read: 1_000, output: 10 }, idempotency_key: key,
      }, "instance-1", {
        owner_user_id: MEMBER, visibility: "private", access_level: "full", source_resource_type: null,
        source_resource_id: null, project_folder_id: null, project_id: null, grant_snapshots: [],
      }, OCCURRED_AT);
      if (key === "legacy") { event.request_count = 1; event.metadata_json = {}; }
      await repository.appendEvent(event);
    }
    const filters = { activeSpaceId: SPACE, userId: MEMBER, view: "mine" as const,
      from: "2026-07-01T00:00:00.000Z", to: "2026-08-01T00:00:00.000Z" };
    expect((await repository.aggregate(filters)).totals).toMatchObject({
      event_count: 4, request_count: 22, unknown_request_count_events: 2, cache_read_input_tokens: 3_000,
    });
    const events = await repository.listEvents(filters);
    const cli = events.items.map(eventToOut).filter(event => event.execution_channel === "local_cli");
    expect(cli.filter(event => event.request_count_known === false)).toHaveLength(2);
    expect(cli.filter(event => event.request_count_known === false).every(event => event.request_count === 0)).toBe(true);
    expect((await repository.aggregate({ ...filters, userId: OWNER })).totals.event_count).toBe(0);
  });
  it("persists catalog zero separately from an unknown cost", async () => {
    if (!db.available) return;
    const repository = await seed("none");
    await repository.appendEvent(normalizeUsageObservation(
      {
        space_id: SPACE,
        event_type: "llm.generation",
        source_type: "local_run",
        execution_channel: "managed_api",
        provider_type: "openai",
        estimated_cost_usd: 0,
        cost_accuracy: "catalog",
        cost_details: { source: "pi_ai_catalog", total: 0 },
        idempotency_key: "catalog-zero",
      },
      "instance-1",
      {
        owner_user_id: MEMBER,
        visibility: "private",
        access_level: "full",
        source_resource_type: null,
        source_resource_id: null,
        project_folder_id: null,
        project_id: null,
        grant_snapshots: [],
      },
      OCCURRED_AT,
    ));

    const rows = await db.pool.query<{
      idempotency_key: string;
      estimated_cost_usd: string | null;
      cost_accuracy: string;
      cost_details_json: Record<string, unknown>;
    }>(
      `SELECT idempotency_key, estimated_cost_usd, cost_accuracy, cost_details_json
         FROM token_usage_events
        ORDER BY idempotency_key`,
    );
    expect(rows.rows).toEqual([
      expect.objectContaining({
        idempotency_key: "catalog-zero",
        estimated_cost_usd: "0.00000000",
        cost_accuracy: "catalog",
        cost_details_json: { source: "pi_ai_catalog", total: 0 },
      }),
      expect.objectContaining({
        idempotency_key: "oversight-none",
        estimated_cost_usd: null,
        cost_accuracy: "unknown",
        cost_details_json: {},
      }),
    ]);
  });

  it("leaves ambient host history out when imported usage is excluded", async () => {
    if (!db.available) return;
    const repository = await seed("none");
    await repository.appendEvent(normalizeUsageObservation(
      {
        space_id: SPACE,
        event_type: "cli.history_usage",
        source_type: "ambient_host_history",
        execution_channel: "local_cli_transcript",
        provider_type: "anthropic",
        provider_usage: { input_tokens: 100, output_tokens: 50 },
        idempotency_key: "ambient-import",
      },
      "instance-1",
      {
        owner_user_id: MEMBER,
        visibility: "private",
        access_level: "full",
        source_resource_type: null,
        source_resource_id: null,
        project_folder_id: null,
        project_id: null,
        grant_snapshots: [],
      },
      OCCURRED_AT,
    ));
    const filters = {
      activeSpaceId: SPACE,
      userId: MEMBER,
      view: "mine" as const,
      from: "2026-07-01T00:00:00.000Z",
      to: "2026-08-01T00:00:00.000Z",
    };

    expect((await repository.aggregate(filters)).totals.event_count).toBe(2);
    expect((await repository.aggregate({ ...filters, includeImported: false })).totals.event_count).toBe(1);
  });

  it.each<[OversightMode, number, number]>([
    ["none", 0, 0],
    ["summary", 1, 0],
    ["content", 1, 1],
    ["full", 1, 1],
  ])(
    "oversight_mode=%s exposes member-private usage to an admin as %i aggregate event(s) and %i detail event(s)",
    async (mode, aggregateCount, detailCount) => {
      if (!db.available) return;
      const repository = await seed(mode);
      const filters = {
        activeSpaceId: SPACE,
        userId: ADMIN,
        view: "all_visible" as const,
        from: "2026-07-01T00:00:00.000Z",
        to: "2026-08-01T00:00:00.000Z",
      };

      const aggregate = await repository.aggregate(filters);
      const details = await repository.listEvents(filters);

      expect(aggregate.totals.event_count).toBe(aggregateCount);
      expect(details.total).toBe(detailCount);
      if (mode === "summary") {
        expect(aggregate.items).toHaveLength(1);
        expect(aggregate.items[0]).toMatchObject({ group_key: "summary", group_label: "Shared summary" });
      }
    },
  );
});
