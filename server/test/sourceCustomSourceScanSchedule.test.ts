import { seedSpaceMember } from "./support/domainSeeds.js";
import { countDueSourceConnections, retireLegacyChannelSchedules } from "../src/modules/sources/sourceConnectionScheduler.js";
import type { CustomSourcePipelineDefinition } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { customSourcePolicyEnvelope, CUSTOM_SOURCE_LIST_PIPELINE } from "./support/customSourceFixtures.js";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { enqueueDueSourceGoals } from "../src/modules/sources/goals/worker.js";
import { reclaimStuckCustomSourceHandlerRuns } from "../src/modules/sources/customSources/customSourceScanSchedule.js";
import { runPendingCustomSourceHandlerRuns } from "../src/modules/sources/customSources/customSourceScanWorker.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { sha256 } from "../src/modules/sources/sourceRepositoryMappers.js";
import { PgSourcesRepository } from "../src/modules/sources/repository.js";
import { SourceChannelService } from "../src/modules/sources/channels/sourceChannelService.js";

// Real-Postgres + declarative pipeline + real local HTTP server (not a live
// external provider — a loopback server this test controls) integration
// tests for the custom-source scan scheduler and worker.


const SPACE_A = "space-a";
const CUSTOM_SOURCE_INSTANCE_RUNNER_SETTINGS_KEY = "source.custom_source.runner";

let config: ServerConfig | undefined;
let artifactStorageRoot: string | undefined;
let httpServer: Server | undefined;
let serverPort = 0;
let fetchCount = 0;
/** Runs inside the fixture server before it answers, i.e. while a scan is in flight. */
let duringFetch: (() => Promise<void>) | undefined;

const db = useTestDatabase(import.meta.filename, { max: 10 });

beforeAll(async () => {
  if (!db.available) return;
  httpServer = createServer((_req, res) => {
    fetchCount++;
    const hook = duringFetch;
    duringFetch = undefined;
    void (hook ? hook() : Promise.resolve()).finally(() => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<html><body>
        <div class="article"><a href="/a1">First Title</a><p>First excerpt text.</p></div>
      </body></html>`);
    });
  });
  await new Promise<void>((resolveListen) => httpServer!.listen(0, "127.0.0.1", resolveListen));
  const address = httpServer.address();
  serverPort = typeof address === "object" && address ? address.port : 0;
});

afterAll(async () => {
  await new Promise<void>((resolveClose) => (httpServer ? httpServer.close(() => resolveClose()) : resolveClose()));
});

beforeEach(async () => {
  fetchCount = 0;
  if (!db.available) return;
  await resetTables(
    db.pool,
    ["source_goals", "jobs", "retrieval_edges", "retrieval_chunks", "retrieval_aliases", "retrieval_objects", "source_handler_runs", "source_handler_versions", "source_recipe_versions", "source_channel_item_links", "source_channel_user_subscriptions", "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "scheduler_tasks", "settings", "artifacts", "extraction_jobs", "source_items", "source_snapshots", "extracted_evidence", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  // The real schema enforces space_memberships -> spaces -> users. Do not
  // load a hand-maintained schema copy: it omits foreign keys and columns
  // the code selects, and passes rows production would reject.
  await db.pool.query(
    `INSERT INTO users (id, display_name, status, created_at, updated_at, email, registration_source)
     VALUES ('user-1', 'User', 'active', now(), now(), lower(gen_random_uuid()::text || '@test.invalid'), 'system')`,
  );
  await db.pool.query(
    `INSERT INTO spaces (id, name, type, created_by_user_id, created_at, updated_at)
     VALUES ($1, 'Space A', 'team', 'user-1', now(), now())`,
    [SPACE_A],
  );
  await db.pool.query(
    `INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at)
     VALUES ('custom-source-scheduler-owner', $1, 'user-1', 'owner', 'active', now(), now())`,
    [SPACE_A],
  );
  await db.pool.query(
    `INSERT INTO source_connectors (
       id, connector_key, display_name, connector_type, ingestion_mode, status,
       capabilities_json, created_at, updated_at
     ) VALUES
       ('connector-custom-source', 'custom_source', 'Custom Source', 'external_url', 'pull', 'active', '{}'::jsonb, now(), now()),
       ('connector-rss', 'rss', 'RSS Feed', 'external_feed', 'pull', 'active', '{}'::jsonb, now(), now())`,
  );
  await db.pool.query(
    `INSERT INTO source_providers (
       id, provider_key, display_name, provider_kind, category, status,
       capabilities_json, created_at, updated_at
     ) VALUES
       ('provider-custom-source', 'custom_source', 'Custom Source', 'named', 'general', 'active', '{}'::jsonb, now(), now()),
       ('provider-rss', 'rss', 'RSS Feed', 'named', 'general', 'active', '{}'::jsonb, now(), now())`,
  );
  await db.pool.query(
    `INSERT INTO source_provider_connectors (
       id, provider_id, connector_id, status, priority, capabilities_json, created_at, updated_at
     ) VALUES
       ('mapping-custom-source', 'provider-custom-source', 'connector-custom-source', 'active', 0, '{}'::jsonb, now(), now()),
       ('mapping-rss', 'provider-rss', 'connector-rss', 'active', 0, '{}'::jsonb, now(), now())`,
  );
  artifactStorageRoot = await mkdtemp(join(tmpdir(), "custom-source-scan-schedule-artifacts-"));
  config = {
    ...loadConfig({}),
    artifactStorageRoot,
    customSourceAllowedLanguages: ["typescript_node", "declarative_pipeline_v1"],
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  duringFetch = undefined;
  if (artifactStorageRoot) await rm(artifactStorageRoot, { recursive: true, force: true });
});

// The origin is overridden per test with the real port.
const POLICY_ENVELOPE = customSourcePolicyEnvelope({ language: "declarative_pipeline_v1", allowed_network_origins: [`http://127.0.0.1:0`] });

async function insertConnection(input: {
  id: string;
  handlerKind: "built_in" | "generated_custom";
  ownerId?: string;
  status?: string;
  fetchFrequency?: string;
  activeHandlerVersionId?: string | null;
  repairStatus?: string;
  nextCheckAt?: string | null;
  endpointUrl?: string;
}): Promise<void> {
  const owner = input.ownerId ?? "user-1";
  await db.pool.query(
    `INSERT INTO source_connections (
       id, space_id, provider_connector_id, owner_user_id, name, status,
       capture_policy, trust_level, consent_json, policy_json, config_json,
       handler_kind, active_handler_version_id, repair_status,
       created_at, updated_at
     ) VALUES ($1, $2, $3, $8, 'Test source', $4,
       'extract_text', 'normal', '{}'::jsonb, '{}'::jsonb, '{}'::jsonb,
       $5, $6, $7, now(), now())`,
    [
      input.id,
      SPACE_A,
      input.handlerKind === "built_in" ? "mapping-rss" : "mapping-custom-source",
      input.status ?? "active",
      input.handlerKind,
      input.activeHandlerVersionId ?? null,
      input.repairStatus ?? "ok",
      owner,
    ],
  );
  const status = input.status ?? "active";
  const fetchFrequency = input.fetchFrequency ?? "hourly";
  await db.pool.query(
    `INSERT INTO source_channels (
       id, space_id, source_connection_id, created_by_user_id, name, channel_type,
       endpoint_url, query_json, provider_query_json, query_fingerprint, status,
       fetch_frequency, schedule_rule_json, created_at, updated_at
     ) VALUES ($1,$2,$1,$8,'Test channel',$3,$4,'{}'::jsonb,'{}'::jsonb,$1,$5,$6,$7::jsonb,now(),now())`,
    [
      input.id,
      SPACE_A,
      input.handlerKind === "built_in" ? "feed" : "custom_source",
      input.endpointUrl ?? `http://127.0.0.1:${serverPort}/feed`,
      status === "archived" ? "archived" : status,
      fetchFrequency,
      JSON.stringify(fetchFrequency === "manual" ? null : { frequency: fetchFrequency, ...(fetchFrequency === "hourly" ? { minute: 0 } : { hour: 0, minute: 0 }) }),
      owner,
    ],
  );
  await db.pool.query(
    `INSERT INTO source_channel_user_subscriptions (id, space_id, source_channel_id, user_id, status, created_at, updated_at)
     VALUES ($1,$2,$3,$4,'subscribed',now(),now())`,
    [randomUUID(), SPACE_A, input.id, owner],
  );
  const nextRunAt =
    status === "active" && fetchFrequency !== "manual"
      ? input.nextCheckAt ?? new Date(0).toISOString()
      : null;
  await db.pool.query(
    `INSERT INTO scheduler_tasks (
       id, task_type, task_key, scope_type, scope_id, space_id, user_id, status,
       next_run_at, last_run_at, state_json, metadata_json, created_at, updated_at
     ) VALUES (
       $1, 'source_channel_scan', $2, 'space', $3, $3, $7, $4,
       $5, NULL, '{}'::jsonb, $6::jsonb, now(), now()
     )`,
    [
      randomUUID(),
      input.id,
      SPACE_A,
      status === "archived" ? "archived" : status === "active" ? "active" : "paused",
      nextRunAt,
      JSON.stringify({ source_channel_id: input.id }),
      owner,
    ],
  );
}

it("counts only readable connections with a runnable due channel", async (ctx) => {
  if (!db.available) return ctx.skip();
  for (const user of ["due-owner", "future-owner", "scan-viewer"]) {
    await seedSpaceMember(db.pool, { space: SPACE_A, user });
  }
  await insertConnection({ id: "due-source", handlerKind: "built_in", ownerId: "due-owner" });
  await insertConnection({ id: "future-source", handlerKind: "built_in", ownerId: "future-owner", nextCheckAt: "2099-01-01T00:00:00Z" });
  await insertConnection({ id: "manual-source", handlerKind: "built_in", ownerId: "scan-viewer", fetchFrequency: "manual" });
  await insertConnection({ id: "private-source", handlerKind: "built_in" });
  await db.pool.query("UPDATE source_connections SET visibility = 'private' WHERE id = 'private-source'");
  await db.pool.query("UPDATE source_connections SET visibility = 'space_shared' WHERE id = ANY($1)", [
    ["due-source", "future-source", "manual-source"],
  ]);
  // The stock migration moves each due time onto its channel topic's tick unchanged; the count reads those ticks.
  expect(await retireLegacyChannelSchedules(db.pool)).toBe(4);
  expect(await countDueSourceConnections(db.pool, { spaceId: SPACE_A, userId: "scan-viewer" })).toBe(1);
  expect(await countDueSourceConnections(db.pool, { spaceId: SPACE_A, userId: "user-1" })).toBe(2);
});

const PIPELINE = CUSTOM_SOURCE_LIST_PIPELINE as CustomSourcePipelineDefinition;

async function insertActiveHandlerVersion(
  connectionId: string,
  options: { legacy?: boolean; pipeline?: CustomSourcePipelineDefinition; policyEnvelope?: typeof POLICY_ENVELOPE } = {},
): Promise<string> {
  const versionId = randomUUID();
  const pipeline = options.pipeline ?? PIPELINE;
  // Retained historical metadata needs no code artifact: removed languages
  // must be refused before any handler content can be required or read.
  const source = options.legacy ? "retired-typescript-handler" : JSON.stringify(pipeline);
  const artifactId = null;
  const envelope = { ...(options.policyEnvelope ?? { ...POLICY_ENVELOPE, allowed_network_origins: [`http://127.0.0.1:${serverPort}`] }),
    language: options.legacy ? "typescript_node" : "declarative_pipeline_v1" };
  await db.pool.query(
    `INSERT INTO source_handler_versions (
       id, space_id, source_connection_id, version_number, language, entrypoint,
       handler_artifact_id, manifest_json, policy_envelope_json, checksum, status,
       created_at, activated_at
     ) VALUES ($1, $2, $3, 1, $7, $8, $4, $9::jsonb, $5::jsonb, $6, 'active', $10, $10)`,
    [versionId, SPACE_A, connectionId, artifactId, JSON.stringify(envelope), sha256(source),
      envelope.language, options.legacy ? "handler.cjs" : "pipeline", JSON.stringify(options.legacy ? {} : { pipeline }), new Date().toISOString()],
  );
  await db.pool.query(`UPDATE source_connections SET active_handler_version_id = $1 WHERE id = $2`, [versionId, connectionId]);
  return versionId;
}

/** One pass of the one collection scheduler (it also migrates the legacy per-Channel rows inserted above). */
async function collectDue(): Promise<void> {
  await enqueueDueSourceGoals(db.pool, config!);
}
/** Handler runs one scheduler pass queued. */
async function enqueueCustom(): Promise<number> {
  const count = async () => (await db.pool.query<{ n: number }>("SELECT count(*)::int n FROM source_handler_runs")).rows[0]!.n;
  const before = await count();
  await collectDue();
  return (await count()) - before;
}
/** The Channel's collection tick (its channel topic's). */
async function channelTick(channelId: string) {
  return (await db.pool.query<{ status: string; next_run_at: Date | null; last_run_at: Date | null }>(
    `SELECT t.status, t.next_run_at, t.last_run_at FROM scheduler_tasks t JOIN source_goals g ON g.id = t.task_key
      WHERE t.task_type = 'source_goal_tick' AND g.legacy_channel_id = $1`, [channelId])).rows[0];
}
/** The connector's scan state row (cursor and last run only). */
async function scanState(channelId: string) {
  return (await db.pool.query<{ status: string; next_run_at: Date | null; last_run_at: Date | null }>(
    `SELECT status, next_run_at, last_run_at FROM scheduler_tasks WHERE task_type = 'source_channel_scan' AND task_key = $1`, [channelId])).rows[0];
}
async function makeDue(channelId: string): Promise<void> {
  await db.pool.query(
    `UPDATE scheduler_tasks t SET next_run_at = $2 FROM source_goals g
      WHERE t.task_type = 'source_goal_tick' AND t.task_key = g.id AND g.legacy_channel_id = $1`, [channelId, new Date(0).toISOString()]);
}
async function scanJobs(connectionId: string) {
  return (await db.pool.query<{ id: string; metadata_json: Record<string, unknown> }>(
    `SELECT id, metadata_json FROM extraction_jobs WHERE connection_id = $1 AND job_type = 'connection_scan' ORDER BY created_at`, [connectionId])).rows;
}

describe("scheduled Channel collection through the goal scheduler", () => {
  it("queues a built-in Channel's due scan once, as its channel topic, with no Agent bound", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "built_in" });
    await collectDue();
    const jobs = await scanJobs(connId);
    expect(jobs).toHaveLength(1);
    const topic = (await db.pool.query(`SELECT id, agent_id, runtime_profile_id, status FROM source_goals WHERE legacy_channel_id = $1`, [connId])).rows[0];
    expect(topic).toMatchObject({ agent_id: null, runtime_profile_id: null, status: "running" });
    expect(jobs[0]!.metadata_json).toMatchObject({ created_by: "source_goal_schedule", source_channel_id: connId, source_goal_id: topic.id });
    // The retired row is cursor state only; the topic's tick moved past now.
    const legacy = (await db.pool.query(`SELECT status, next_run_at FROM scheduler_tasks WHERE task_type = 'source_channel_scan' AND task_key = $1`, [connId])).rows[0];
    expect(legacy).toMatchObject({ status: "archived", next_run_at: null });
    const tick = (await db.pool.query<{ next_run_at: Date }>(`SELECT next_run_at FROM scheduler_tasks WHERE task_type = 'source_goal_tick' AND task_key = $1`, [topic.id])).rows[0];
    expect(tick!.next_run_at.getTime()).toBeGreaterThan(Date.now());
    await collectDue();
    expect(await scanJobs(connId)).toHaveLength(1);
  });

  it("leaves a Custom Source Channel with no active handler version, or one whose repair is disabled, unscanned", async () => {
    if (!db.available || !config) return;
    const noVersion = randomUUID();
    const disabled = randomUUID();
    await insertConnection({ id: noVersion, handlerKind: "generated_custom" });
    await db.pool.query(`UPDATE source_connections SET name = 'Unversioned source' WHERE id = $1`, [noVersion]);
    await insertConnection({ id: disabled, handlerKind: "generated_custom", repairStatus: "disabled" });
    await insertActiveHandlerVersion(disabled);
    await collectDue();
    expect(await scanJobs(noVersion)).toHaveLength(0);
    expect(await scanJobs(disabled)).toHaveLength(0);
    const reasons = (await db.pool.query<{ reason: string }>(
      `SELECT t.metadata_json->>'blocked_reason' AS reason FROM scheduler_tasks t JOIN source_goals g ON g.id = t.task_key
        WHERE t.task_type = 'source_goal_tick' AND g.legacy_channel_id = ANY($1) ORDER BY g.legacy_channel_id = $2 DESC`, [[noVersion, disabled], disabled])).rows;
    expect(reasons.map((r) => r.reason)).toEqual(["source_repair_disabled", "source_channel_not_scannable"]);
  });

  it("queues an eligible Custom Source Channel with a paired extraction_job + source_handler_run, never twice while queued", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom" });
    const versionId = await insertActiveHandlerVersion(connId);
    await collectDue();

    const runs = await db.pool.query<{ status: string; handler_version_id: string; extraction_job_id: string }>(
      `SELECT status, handler_version_id, extraction_job_id FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]).toMatchObject({ status: "queued", handler_version_id: versionId });
    const job = await db.pool.query(`SELECT job_type, status FROM extraction_jobs WHERE id = $1`, [runs.rows[0]?.extraction_job_id]);
    expect(job.rows[0]?.job_type).toBe("connection_scan");

    // Due again while its scan is still queued: that scan is this slot's collection.
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_type = 'source_goal_tick'`);
    await collectDue();
    expect((await db.pool.query(`SELECT 1 FROM source_handler_runs WHERE source_connection_id = $1`, [connId])).rows).toHaveLength(1);
  });

  it("reclaims a stale running handler run so the Channel can be scheduled again", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom" });
    await insertActiveHandlerVersion(connId);
    await collectDue();

    const startedAt = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    await db.pool.query(
      `UPDATE source_handler_runs SET status = 'running', started_at = $2 WHERE source_connection_id = $1`,
      [connId, startedAt],
    );
    await db.pool.query(`UPDATE extraction_jobs SET status = 'running' WHERE connection_id = $1`, [connId]);
    expect(await reclaimStuckCustomSourceHandlerRuns(db.pool, 600)).toBe(1);

    const reclaimed = await db.pool.query<{ status: string; failure_class: string | null }>(
      `SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(reclaimed.rows[0]).toMatchObject({ status: "failed", failure_class: "stuck_reclaimed" });
    const job = await db.pool.query<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({ status: "failed", error_code: "stuck_reclaimed" });

    // An interruption in the older two-statement reaper left this mismatch.
    await db.pool.query(`UPDATE extraction_jobs SET status = 'running' WHERE connection_id = $1`, [connId]);
    expect(await reclaimStuckCustomSourceHandlerRuns(db.pool, 600)).toBe(0);
    await db.pool.query(`UPDATE extraction_jobs SET status = 'failed' WHERE connection_id = $1`, [connId]);

    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at = now() - interval '1 minute' WHERE task_type = 'source_goal_tick'`);
    await collectDue();
    expect((await db.pool.query(`SELECT 1 FROM source_handler_runs WHERE source_connection_id = $1`, [connId])).rows).toHaveLength(2);
  });
});

describe("Source channel schedule rule", () => {
  it("keeps a custom schedule rule across pause and resume", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "built_in", fetchFrequency: "daily" });
    const channels = new SourceChannelService(db.pool, config);
    const identity = { spaceId: SPACE_A, userId: "user-1" };
    const rule = { frequency: "daily", hour: 9, minute: 30 };
    await channels.update(identity, connId, { fetch_frequency: "daily", schedule_rule: rule });

    const paused = await channels.update(identity, connId, { status: "paused" });
    expect(paused).toMatchObject({ status: "paused", schedule_rule: rule, scan_state: { next_run_at: null } });

    const resumed = await channels.update(identity, connId, { status: "active" });
    expect(resumed?.schedule_rule).toEqual(rule);
    const next = new Date(resumed!.scan_state.next_run_at as string);
    expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([9, 30]);
  });
});

describe("Custom Source scan now", () => {
  it("manual scan for a generated_custom connection creates and runs the paired handler run", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    const slot = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3 * 3_600_000).toISOString();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: slot });
    const versionId = await insertActiveHandlerVersion(connId);
    const repo = new PgSourcesRepository(db.pool, config, fixtureServerGuard);

    const job = await new SourceChannelService(db.pool, config).scan(
      { spaceId: SPACE_A, userId: "user-1" },
      connId,
    );
    expect(job.status).toBe("pending");

    const run = await db.pool.query<{ status: string; handler_version_id: string; extraction_job_id: string }>(
      `SELECT status, handler_version_id, extraction_job_id FROM source_handler_runs WHERE extraction_job_id = $1`,
      [job.id],
    );
    expect(run.rows[0]).toMatchObject({
      status: "queued",
      handler_version_id: versionId,
      extraction_job_id: job.id,
    });

    const completed = await repo.runJob({ spaceId: SPACE_A, userId: "user-1" }, job.id);
    expect(completed.status).toBe("succeeded");
    expect(completed.items_created).toBe(1);

    const completedRun = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_runs WHERE extraction_job_id = $1`,
      [job.id],
    );
    expect(completedRun.rows[0]?.status).toBe("succeeded");
    // The manual scan leaves the scheduled collection still ahead where it was.
    await collectDue();
    const task = await db.pool.query<{ next_run_at: Date }>(
      `SELECT t.next_run_at FROM scheduler_tasks t JOIN source_goals g ON g.id = t.task_key WHERE t.task_type = 'source_goal_tick' AND g.legacy_channel_id = $1`, [connId]);
    expect(task.rows[0]?.next_run_at.toISOString()).toBe(slot);
  });
});

describe("runPendingCustomSourceHandlerRuns", () => {
  it.for(["scheduled", "manual"] as const)("preserves a committed Handler outcome when writing the paired job fails (%s)", async (mode, ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connection = randomUUID();
    await insertConnection({ id: connection, handlerKind: "generated_custom" });
    await insertActiveHandlerVersion(connection);
    const repo = new PgSourcesRepository(db.pool, config, fixtureServerGuard);
    const identity = { spaceId: SPACE_A, userId: "user-1" };
    const manualJob = mode === "manual" ? await repo.scanChannel(identity, connection) : null;
    if (!manualJob) expect(await enqueueCustom()).toBe(1);
    const sends = fetchCount;

    const realQuery = db.pool.query.bind(db.pool);
    const query = vi.spyOn(db.pool, "query").mockImplementation(((sql: string, params?: unknown[]) => {
      if (typeof sql === "string" && sql.includes("items_seen = $4") && params?.[1] === "succeeded") {
        throw new Error("Synthetic job write failure");
      }
      return realQuery(sql, params);
    }) as typeof db.pool.query);
    try {
      if (manualJob) {
        expect(await repo.runJob(identity, manualJob.id)).toMatchObject({ status: "succeeded" });
        expect(fetchCount).toBe(sends + 1);
      } else {
        expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);
      }
    } finally {
      query.mockRestore();
    }

    const receipt = await db.pool.query(
      "SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id = $1", [connection],
    );
    expect(receipt.rows[0]).toMatchObject({ status: "succeeded", failure_class: null });
    const job = await db.pool.query("SELECT status FROM extraction_jobs WHERE connection_id = $1", [connection]);
    expect(job.rows[0]).toMatchObject({ status: manualJob ? "succeeded" : "running" });
  });

  it("settles the ExtractionJob from a committed Handler receipt without repeating the fetch", async (ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connection = randomUUID();
    await insertConnection({ id: connection, handlerKind: "generated_custom" });
    await insertActiveHandlerVersion(connection);
    expect(await enqueueCustom()).toBe(1);
    const handler = (await db.pool.query<{ extraction_job_id: string }>(
      `UPDATE source_handler_runs SET status='succeeded',completed_at=now()-interval '2 minutes',
              validation_result_json='{"items_created":2,"items_updated":1}'
        WHERE source_connection_id=$1 RETURNING extraction_job_id`, [connection],
    )).rows[0]!;
    await db.pool.query("UPDATE extraction_jobs SET status='running' WHERE id=$1", [handler.extraction_job_id]);
    const sends = fetchCount;

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(0);
    expect(fetchCount).toBe(sends);
    const job = (await db.pool.query("SELECT status,items_seen,items_created,items_updated FROM extraction_jobs WHERE id=$1", [handler.extraction_job_id])).rows[0];
    expect(job).toEqual({ status: "succeeded", items_seen: 3, items_created: 2, items_updated: 1 });
  });

  it.for(["scheduled", "manual"] as const)("blocks a retained legacy handler before fetching or producing output (%s)", async (mode, ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom" });
    const versionId = await insertActiveHandlerVersion(connId, { legacy: true });
    const artifactsBefore = (await db.pool.query("SELECT count(*)::int n FROM artifacts")).rows[0].n;
    if (mode === "scheduled") {
      expect(await enqueueCustom()).toBe(1);
      expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);
    } else {
      const repo = new PgSourcesRepository(db.pool, config, fixtureServerGuard);
      const identity = { spaceId: SPACE_A, userId: "user-1" };
      const job = await repo.scanChannel(identity, connId);
      expect(await repo.runJob(identity, job.id)).toMatchObject({ status: "failed", error_code: "handler_language_removed" });
    }
    expect(fetchCount).toBe(0);
    expect((await db.pool.query("SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id=$1", [connId])).rows)
      .toEqual([{ status: "blocked", failure_class: "handler_language_removed" }]);
    expect((await db.pool.query("SELECT status, error_code FROM extraction_jobs WHERE connection_id=$1", [connId])).rows)
      .toEqual([{ status: "failed", error_code: "handler_language_removed" }]);
    expect((await db.pool.query("SELECT id FROM source_items WHERE connection_id=$1", [connId])).rows).toEqual([]);
    expect((await db.pool.query("SELECT count(*)::int n FROM artifacts")).rows[0].n).toBe(artifactsBefore);
    expect((await db.pool.query("SELECT active_handler_version_id FROM source_connections WHERE id=$1", [connId])).rows[0].active_handler_version_id).toBe(versionId);
  });

  it("processes a queued run end-to-end: materializes an source_item, completes the extraction_job, and advances the scheduler task", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId);
    await enqueueCustom();

    const processed = await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard);
    expect(processed).toBe(1);

    const run = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]?.status).toBe("succeeded");

    const job = await db.pool.query<{ status: string; items_created: number }>(
      `SELECT status, items_created FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]?.status).toBe("succeeded");
    expect(job.rows[0]?.items_created).toBe(1);

    const items = await db.pool.query(`SELECT title, source_uri FROM source_items WHERE connection_id = $1`, [connId]);
    expect(items.rows).toHaveLength(1);
    expect(items.rows[0]?.title).toBe("First Title");

    // The scan records its last run; the next collection moved on when it was admitted.
    expect((await scanState(connId))?.last_run_at).not.toBeNull();
    expect((await channelTick(connId))!.next_run_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("advances the scheduler task even when the fetch fails, avoiding a tight retry loop", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    // Point at a closed port so the worker's fetch fails.
    await insertConnection({
      id: connId,
      handlerKind: "generated_custom",
      endpointUrl: "http://127.0.0.1:1",
      nextCheckAt: new Date(0).toISOString(),
    });
    await insertActiveHandlerVersion(connId);
    await enqueueCustom();

    const processed = await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard);
    expect(processed).toBe(1);

    const run = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]?.status).toBe("failed");

    const job = await db.pool.query(
      `SELECT error_code, error_message FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({
      error_code: "endpoint_fetch_failed",
      error_message: "Custom Source scan failed (endpoint_fetch_failed).",
    });

    expect((await channelTick(connId))!.next_run_at!.getTime()).toBeGreaterThan(Date.now());

    // Not re-enqueued immediately after failure (next_run_at moved into the future).
    const reEnqueued = await enqueueCustom();
    expect(reEnqueued).toBe(0);
  });

  it("fails the run and advances the schedule when its credential cannot be resolved", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId, {
      policyEnvelope: {
        ...POLICY_ENVELOPE,
        allowed_network_origins: [`http://127.0.0.1:${serverPort}`],
        credential_ref: "missing-credential",
      },
    });
    await enqueueCustom();

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const run = await db.pool.query<{ status: string }>(
      `SELECT status FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows.map((row) => row.status)).toEqual(["failed"]);
    expect((await channelTick(connId))!.next_run_at!.getTime()).toBeGreaterThan(Date.now());
    expect(await enqueueCustom()).toBe(0);
  });

  it("keeps a pause made while the scan was running", async () => {
    if (!db.available || !config) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId);
    await enqueueCustom();
    const channels = new SourceChannelService(db.pool, config);
    duringFetch = async () => {
      await channels.update({ spaceId: SPACE_A, userId: "user-1" }, connId, { status: "paused" });
    };

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);

    expect(await channelTick(connId)).toMatchObject({ status: "paused", next_run_at: null });
    expect((await scanState(connId))?.last_run_at).not.toBeNull();
  });

  it("records a blocked handler run and fails the paired extraction_job", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId, {
      policyEnvelope: {
        ...POLICY_ENVELOPE,
        allowed_network_origins: [`http://127.0.0.1:${serverPort}`],
        browser_automation_enabled: true,
      },
    });
    await enqueueCustom();

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const run = await db.pool.query<{ id: string; status: string; failure_class: string | null }>(
      `SELECT id, status, failure_class FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]).toMatchObject({ status: "blocked", failure_class: "browser_automation_requested" });
    const job = await db.pool.query<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({ status: "failed", error_code: "browser_automation_requested" });
    const connection = await db.pool.query<{ last_handler_run_id: string | null }>(
      `SELECT last_handler_run_id FROM source_connections WHERE id = $1`,
      [connId],
    );
    expect(connection.rows[0]?.last_handler_run_id).toBe(run.rows[0]?.id);
  });

  it("records runner_disabled from the instance setting and fails the paired extraction_job", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await db.pool.query(
      `INSERT INTO settings (
         id, scope_type, scope_id, settings_key, settings_json, updated_by_user_id, created_at, updated_at
       ) VALUES ($1, 'instance', 'instance', $2, $3::jsonb, 'user-1', now(), now())`,
      [
        randomUUID(),
        CUSTOM_SOURCE_INSTANCE_RUNNER_SETTINGS_KEY,
        JSON.stringify({ runner_enabled: false }),
      ],
    );
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId);
    await enqueueCustom();

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const run = await db.pool.query<{ status: string; failure_class: string | null }>(
      `SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]).toMatchObject({ status: "blocked", failure_class: "runner_disabled" });
    const job = await db.pool.query<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({ status: "failed", error_code: "runner_disabled" });
  });

  it("records a nonzero_exit handler run and fails the paired extraction_job", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId, {
      pipeline: { ...PIPELINE, output: { items_var: "unbound_items" } },
    });
    await enqueueCustom();

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const run = await db.pool.query<{ status: string; failure_class: string | null }>(
      `SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]).toMatchObject({ status: "failed", failure_class: "nonzero_exit" });
    const job = await db.pool.query<{ status: string; error_code: string | null }>(
      `SELECT status, error_code FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({ status: "failed", error_code: "nonzero_exit" });
  });

  it("records a timeout handler run and fails the paired extraction_job", async () => {
    if (!db.available || !config) return;
    config = { ...config, customSourceTimeoutMsMax: 100 };
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom", nextCheckAt: new Date(0).toISOString() });
    await insertActiveHandlerVersion(connId, {
      pipeline: { ...PIPELINE, steps: [
        { type: "fetch_page", url: `http://127.0.0.1:${serverPort}/pipeline`, bind: "list_page" },
        ...PIPELINE.steps.slice(1),
      ] },
    });
    const realNow = Date.now;
    let elapsed = 0;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + elapsed);
    // Advance the interpreter clock during its live request, after the worker prefetch.
    duringFetch = async () => { duringFetch = async () => { elapsed = 1000; }; };
    await enqueueCustom();

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);

    const run = await db.pool.query<{ status: string; failure_class: string | null }>(
      `SELECT status, failure_class FROM source_handler_runs WHERE source_connection_id = $1`,
      [connId],
    );
    expect(run.rows[0]).toMatchObject({ status: "failed", failure_class: "timeout" });
    const job = await db.pool.query<{ status: string; error_code: string | null; error_message: string | null }>(
      `SELECT status, error_code, error_message FROM extraction_jobs WHERE connection_id = $1`,
      [connId],
    );
    expect(job.rows[0]).toMatchObject({ status: "failed", error_code: "timeout", error_message: "Custom Source scan failed (timeout)." });
  });
});

describe("automatic Custom Source repair status transitions", () => {
  async function resetForNextRun(connId: string): Promise<void> {
    await makeDue(connId);
  }

  it.for(["running", "failed"] as const)("does not count unpaired %s Handler runs toward repair", async (status, ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connection = randomUUID();
    await insertConnection({
      id: connection, handlerKind: "generated_custom", endpointUrl: "http://127.0.0.1:1",
    });
    const version = await insertActiveHandlerVersion(connection);
    expect(await enqueueCustom()).toBe(1);
    await db.pool.query(
      `INSERT INTO source_handler_runs (id, space_id, source_connection_id, handler_version_id, status, created_at, started_at)
       SELECT gen_random_uuid()::text, $1, $2, $3, $4, now() + interval '1 second', now()
       FROM generate_series(1, 2)`,
      [SPACE_A, connection, version, status],
    );

    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);
    const source = await db.pool.query("SELECT repair_status FROM source_connections WHERE id = $1", [connection]);
    expect(source.rows[0]).toMatchObject({ repair_status: "ok" });
  });

  it.for(["direct", "reconcile"] as const)("skips a superseded activation without fetching or advancing its schedule (%s)", async (mode, ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connection = randomUUID();
    await insertConnection({ id: connection, handlerKind: "generated_custom" });
    const version = await insertActiveHandlerVersion(connection);
    expect(await enqueueCustom()).toBe(1);
    await db.pool.query(
      "UPDATE source_handler_runs SET created_at = created_at - interval '1 day' WHERE handler_version_id = $1",
      [version],
    );
    const schedule = () => channelTick(connection);
    const before = await schedule();
    const sends = fetchCount;
    if (mode === "reconcile") {
      await db.pool.query(
        "UPDATE source_handler_runs SET status = 'blocked', failure_class = 'handler_activation_changed', completed_at = now() - interval '2 minutes' WHERE handler_version_id = $1",
        [version],
      );
    }
    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(mode === "direct" ? 1 : 0);
    expect((await db.pool.query("SELECT status FROM source_handler_runs WHERE handler_version_id = $1", [version])).rows)
      .toEqual([{ status: "blocked" }]);
    expect(fetchCount).toBe(sends);
    expect(await schedule()).toEqual(before);
    expect((await db.pool.query("SELECT status, error_code FROM extraction_jobs WHERE connection_id = $1", [connection])).rows)
      .toEqual([{ status: "skipped", error_code: "handler_activation_changed" }]);
    // Its next due collection queues the current activation.
    await makeDue(connection);
    expect(await enqueueCustom()).toBe(1);
  });

  it("starts a new repair failure window when the same version is reactivated", async (ctx) => {
    if (!db.available || !config) return ctx.skip();
    const connection = randomUUID();
    await insertConnection({ id: connection, handlerKind: "generated_custom", endpointUrl: "http://127.0.0.1:1" });
    const version = await insertActiveHandlerVersion(connection);

    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await enqueueCustom()).toBe(1);
      expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);
      await resetForNextRun(connection);
    }

    // Reactivation preserves history but starts a fresh failure window.
    await db.pool.query("UPDATE source_handler_versions SET activated_at = $2 WHERE id = $1", [version, new Date().toISOString()]);
    expect(await enqueueCustom()).toBe(1);
    expect(await runPendingCustomSourceHandlerRuns(db.pool, config, 10, fixtureServerGuard)).toBe(1);

    const source = await db.pool.query("SELECT repair_status FROM source_connections WHERE id = $1", [connection]);
    expect(source.rows[0]).toMatchObject({ repair_status: "ok" });
  });

  it("flips repair_status to repair_required after 3 consecutive failing runs, and back to ok on the next success", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    // A closed port fails deterministically; the working local HTTP server succeeds.
    await insertConnection({
      id: connId,
      handlerKind: "generated_custom",
      endpointUrl: "http://127.0.0.1:1",
      nextCheckAt: new Date(0).toISOString(),
    });
    await insertActiveHandlerVersion(connId);

    for (let attempt = 0; attempt < 3; attempt++) {
      await enqueueCustom();
      expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);
      if (attempt < 2) await resetForNextRun(connId);
    }

    const afterThreeFailures = await db.pool.query<{ repair_status: string }>(
      `SELECT repair_status FROM source_connections WHERE id = $1`,
      [connId],
    );
    expect(afterThreeFailures.rows[0]?.repair_status).toBe("repair_required");

    // Point the connection at the working local HTTP server and run once more.
    await db.pool.query(`UPDATE source_channels SET endpoint_url = $2 WHERE id = $1`, [
      connId,
      `http://127.0.0.1:${serverPort}/feed`,
    ]);
    await resetForNextRun(connId);
    await enqueueCustom();
    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const afterSuccess = await db.pool.query<{ repair_status: string }>(
      `SELECT repair_status FROM source_connections WHERE id = $1`,
      [connId],
    );
    expect(afterSuccess.rows[0]?.repair_status).toBe("ok");
  });

  it("does not flip repair_status while it is repair_pending (an in-flight repair awaiting approval)", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({
      id: connId,
      handlerKind: "generated_custom",
      endpointUrl: "http://127.0.0.1:1",
      nextCheckAt: new Date(0).toISOString(),
      repairStatus: "repair_pending",
    });
    await insertActiveHandlerVersion(connId);

    await enqueueCustom();
    expect(await runPendingCustomSourceHandlerRuns(db.pool, config!, 10, fixtureServerGuard)).toBe(1);

    const after = await db.pool.query<{ repair_status: string }>(
      `SELECT repair_status FROM source_connections WHERE id = $1`,
      [connId],
    );
    expect(after.rows[0]?.repair_status).toBe("repair_pending");
  });
});

describe("one collection scheduler for Channels", () => {
  it("skips the slot of a Channel whose connection is inactive, without holding a place", async () => {
    if (!db.available || !config) return;
    // An active channel whose connection still awaits activation.
    const blocked = randomUUID();
    await insertConnection({ id: blocked, handlerKind: "built_in", status: "paused" });
    await db.pool.query(`UPDATE source_connections SET name = 'Blocked source' WHERE id = $1`, [blocked]);
    await db.pool.query(`UPDATE source_channels SET status = 'active' WHERE id = $1`, [blocked]);
    await db.pool.query(
      `UPDATE scheduler_tasks SET status = 'active', next_run_at = $2 WHERE task_type = 'source_channel_scan' AND task_key = $1`,
      [blocked, new Date(0).toISOString()],
    );
    const runnable = randomUUID();
    await insertConnection({ id: runnable, handlerKind: "built_in", nextCheckAt: new Date(1000).toISOString() });

    await collectDue();
    const jobs = await db.pool.query(`SELECT connection_id FROM extraction_jobs`);
    expect(jobs.rows).toEqual([{ connection_id: runnable }]);
    // Its slot is skipped, not held: the next one comes from its rule, and resuming the connection needs no write.
    const tick = await channelTick(blocked);
    expect(tick?.status).toBe("active");
    expect(tick!.next_run_at!.getTime()).toBeGreaterThan(Date.now());
  });

  it("overlapping scheduler passes queue one Custom Source scan, always with its handler run", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom" });
    await insertActiveHandlerVersion(connId);

    await Promise.all(Array.from({ length: 4 }, () => collectDue()));
    await collectDue();

    const jobs = await db.pool.query<{ id: string }>(`SELECT id FROM extraction_jobs WHERE connection_id = $1`, [connId]);
    const runs = await db.pool.query<{ extraction_job_id: string }>(`SELECT extraction_job_id FROM source_handler_runs WHERE source_connection_id = $1`, [connId]);
    expect(jobs.rows).toHaveLength(1);
    expect(runs.rows).toEqual([{ extraction_job_id: jobs.rows[0]!.id }]);
  });

  it("overlapping scheduler passes queue one recipe scan with its active recipe version", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "generated_custom" });
    const recipeVersion = randomUUID();
    await db.pool.query(
      `INSERT INTO source_recipe_versions (id, space_id, source_connection_id, version_number, recipe_json, policy_envelope_json, status, created_at, activated_at)
       VALUES ($1, $2, $3, 1, '{}'::jsonb, '{}'::jsonb, 'active', now(), now())`,
      [recipeVersion, SPACE_A, connId],
    );
    await db.pool.query(
      `UPDATE source_connections SET handler_kind = 'recipe', active_recipe_version_id = $2 WHERE id = $1`,
      [connId, recipeVersion],
    );

    await Promise.all(Array.from({ length: 4 }, () => collectDue()));

    const jobs = await db.pool.query<{ metadata_json: Record<string, unknown> }>(`SELECT metadata_json FROM extraction_jobs WHERE connection_id = $1`, [connId]);
    expect(jobs.rows).toEqual([{ metadata_json: expect.objectContaining({ implementation: "recipe", recipe_version_id: recipeVersion, source_channel_id: connId, created_by: "source_goal_schedule" }) }]);
    expect((await db.pool.query(`SELECT 1 FROM source_handler_runs WHERE source_connection_id = $1`, [connId])).rows).toEqual([]);
  });

  it("never schedules a Channel a confirmed plan owns, and takes it back only once that plan is stopped", async () => {
    if (!db.available) return;
    const connId = randomUUID();
    await insertConnection({ id: connId, handlerKind: "built_in" });
    const goal = randomUUID();
    const version = randomUUID();
    await db.pool.query(
      `INSERT INTO source_goals (id, space_id, owner_user_id, intent_json, budget_json, status, compatibility_json)
       VALUES ($1, $2, 'user-1', '{"intent":"Watch"}', '{}', 'running', '{}')`,
      [goal, SPACE_A],
    );
    await db.pool.query(
      `INSERT INTO source_goal_bindings (id, space_id, goal_id, source_connection_id, spec_json) VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [randomUUID(), SPACE_A, goal, connId, JSON.stringify({ source_channel_id: connId })],
    );
    await db.pool.query(
      `INSERT INTO source_goal_versions (id, space_id, goal_id, revision, plan_json, created_by_user_id) VALUES ($1, $2, $3, 1, '{}'::jsonb, 'user-1')`,
      [version, SPACE_A, goal],
    );
    await db.pool.query(`UPDATE source_goals SET active_version_id = $2, current_version_id = $2 WHERE id = $1`, [goal, version]);
    await collectDue();
    expect(await scanJobs(connId)).toEqual([]);
    // The plan's takeover snapshot covers this row: it is left exactly as it was.
    expect(await scanState(connId)).toMatchObject({ status: "active" });
    expect((await db.pool.query(`SELECT 1 FROM source_goals WHERE legacy_channel_id = $1`, [connId])).rows).toEqual([]);

    await db.pool.query(`UPDATE source_goals SET status = 'deleted' WHERE id = $1`, [goal]);
    await collectDue();
    await collectDue();
    expect(await scanJobs(connId)).toHaveLength(1);
  });
});
