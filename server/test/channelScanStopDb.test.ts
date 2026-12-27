import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { recordWorkFailure } from "../src/modules/access/workRuns.js";
import { collectSourceChannels } from "../src/modules/monitoringStatus/monitoringCollectors.js";
import { buildSourceSchedulerTasks } from "../src/modules/scheduler/sourceTasks.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real PostgreSQL, dequeued by the real source extraction scheduler (no upstream, model or message): a queued channel
// scan whose work decision is a stop (its connection paused or soft-deleted, its Project archived) ends skipped — nothing
// collected, no failure, backoff, schedule change or alert, its run `unverified` — while a lost basis or a run error
// still fails, counts and routes like before.

const HOME = "3d000000-0000-4000-8000-000000000001";
const OWNER = "3d000000-0000-4000-8000-000000000002";
const CONNECTION = "3d000000-0000-4000-8000-000000000003";
const CHANNEL = "3d000000-0000-4000-8000-000000000004";
const PROJECT = "3d000000-0000-4000-8000-000000000005";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let config: ServerConfig, home: string;

/** Queue one scheduled channel scan and let the real `source_extraction_scheduler` dequeue and run it. */
async function queueAndDrain(): Promise<string> {
  const job = randomUUID();
  await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
    [job, HOME, CONNECTION, JSON.stringify({ source_channel_id: CHANNEL, created_by: "source_goal_schedule" })]);
  await drain();
  return job;
}
async function drain() {
  const task = buildSourceSchedulerTasks(config).find((t) => t.name === "source_extraction_scheduler");
  expect(task).toBeDefined();
  await task!.run();
}
const jobRow = async (id: string) => (await db.pool.query(`SELECT status,error_code,items_seen,items_created FROM extraction_jobs WHERE id=$1`, [id])).rows[0];
const runs = async (id: string) => (await db.pool.query(`SELECT outcome,failure_code FROM work_run_records WHERE item_id=$1 AND run_key=$2`, [CHANNEL, `source_scan:${id}`])).rows;
const failures = async () => (await db.pool.query(`SELECT code FROM work_failure_states WHERE item_id=$1`, [CHANNEL])).rows;
const alerts = async () => Number((await db.pool.query(`SELECT count(*) FROM activity_records WHERE space_id=$1`, [HOME])).rows[0].count);
const channelState = async () => (await db.pool.query(`SELECT row_to_json(c)::text AS c FROM source_channels c WHERE id=$1`, [CHANNEL])).rows[0].c as string;
const schedule = async () => (await db.pool.query(`SELECT coalesce(json_agg(t ORDER BY t.id)::text,'[]') AS t FROM scheduler_tasks t`)).rows[0].t as string;
const centerItem = async () => (await collectSourceChannels({ db: db.pool, config, runId: null, turn: { person: OWNER, spaceId: HOME, projectId: null, audience: "private" } }))
  .items.find((i) => i.id === CHANNEL);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["work_failure_states", "work_run_records", "activity_records", "jobs", "scheduler_tasks", "extraction_jobs", "source_items",
    "source_channels", "source_connections", "source_provider_connectors", "source_providers", "source_connectors", "project_members", "projects",
    "space_memberships", "users", "spaces"], { cascade: true });
  home = await mkdtemp(join(tmpdir(), "rainver-channel-stop-"));
  config = { ...loadConfig({}), rainverHome: home, artifactStorageRoot: join(home, "artifacts"), databaseUrl: db.connectionUri, sourceExtractionSchedulerEnabled: true };
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Home','personal',now(),now())`, [HOME]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Owner','active',now(),now(),'owner-stop@test.invalid','system')`, [OWNER]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), HOME, OWNER]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Reading','active',now(),now())`, [PROJECT, HOME, OWNER]);
  const connector = randomUUID(), provider = randomUUID(), mapping = randomUUID();
  await db.pool.query(`INSERT INTO source_connectors (id,connector_key,display_name,connector_type,ingestion_mode,status,capabilities_json,created_at,updated_at)
     VALUES ($1,'rss','RSS','external_feed','pull','active','{}'::jsonb,now(),now())`, [connector]);
  await db.pool.query(`INSERT INTO source_providers (id,provider_key,display_name,provider_kind,category,status,capabilities_json,created_at,updated_at)
     VALUES ($1,'generic_rss','RSS','generic','feed','active','{}'::jsonb,now(),now())`, [provider]);
  await db.pool.query(`INSERT INTO source_provider_connectors (id,provider_id,connector_id,status,priority,capabilities_json,created_at,updated_at)
     VALUES ($1,$2,$3,'active',0,'{}'::jsonb,now(),now())`, [mapping, provider, connector]);
  await db.pool.query(
    `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,visibility,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Calls feed','active','private','reference_only','normal',$5::jsonb,'{"schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb,'{}'::jsonb,now(),now())`,
    [CONNECTION, HOME, mapping, OWNER, JSON.stringify({ schema_version: 1, owner_user_id: OWNER, subject_user_ids: [OWNER], allowed_reader_user_ids: [], allowed_agent_ids: [], allow_space_admins: false, allow_external_model_egress: false })]);
  // The upstream is a closed local port: a scan that really runs fails to fetch (a run error), so nothing reaches a network.
  await db.pool.query(
    `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,endpoint_url,query_json,provider_query_json,query_fingerprint,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Calls','feed','http://127.0.0.1:9/feed','{}'::jsonb,'{}'::jsonb,'fp','active','daily',now(),now())`, [CHANNEL, HOME, CONNECTION, OWNER]);
});

afterEach(async () => {
  if (home) await rm(home, { recursive: true, force: true });
});

describe("a queued channel scan stopped by its work decision", () => {
  const stops: [string, string, () => Promise<unknown>][] = [
    ["its connection paused", "work_paused", () => db.pool.query(`UPDATE source_connections SET status='paused' WHERE id=$1`, [CONNECTION])],
    ["its connection soft-deleted", "work_stopped", () => db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`, [CONNECTION])],
    ["its Project archived", "work_project_not_active", async () => {
      await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [CONNECTION, PROJECT]);
      await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [PROJECT]);
    }],
  ];
  for (const [label, code, stop] of stops) {
    it(`ends skipped with ${label}: nothing collected, no failure, backoff, schedule change or alert, its run unverified`, async (ctx) => {
      if (!db.available) return ctx.skip();
      await stop();
      const [channelBefore, scheduleBefore, alertsBefore] = [await channelState(), await schedule(), await alerts()];
      const job = await queueAndDrain();
      expect(await jobRow(job)).toMatchObject({ status: "skipped", error_code: code });
      expect(await runs(job)).toEqual([{ outcome: "unverified", failure_code: null }]);
      expect(await failures()).toEqual([]);
      expect(Number((await db.pool.query(`SELECT count(*) FROM source_items`)).rows[0].count)).toBe(0);
      expect(await channelState()).toBe(channelBefore);
      expect(await schedule()).toBe(scheduleBefore);
      expect(await alerts()).toBe(alertsBefore);
      const center = await centerItem();
      if (center) { expect(center.last_outcome).not.toBe("failed"); expect(center.state).not.toBe("failing"); expect(center.last_error_code).toBeNull(); }
      // Settled once: a later drain leaves it and its single run as they are.
      await drain();
      expect(await jobRow(job)).toMatchObject({ status: "skipped", error_code: code });
      expect(await runs(job)).toEqual([{ outcome: "unverified", failure_code: null }]);
    });
  }

  it("keeps an earlier failure as it was: a stop neither opens nor clears one", async (ctx) => {
    if (!db.available) return ctx.skip();
    await recordWorkFailure(db.pool, { spaceId: HOME, category: "source_channel", itemId: CHANNEL, code: "source_http_503" });
    const before = (await db.pool.query(`SELECT code,first_failed_at,last_failed_at FROM work_failure_states WHERE item_id=$1`, [CHANNEL])).rows;
    await db.pool.query(`UPDATE source_connections SET status='paused' WHERE id=$1`, [CONNECTION]);
    const job = await queueAndDrain();
    expect((await jobRow(job)).status).toBe("skipped");
    expect((await db.pool.query(`SELECT code,first_failed_at,last_failed_at FROM work_failure_states WHERE item_id=$1`, [CHANNEL])).rows).toEqual(before);
  });
});

describe("a queued channel scan that really fails", () => {
  it("a lost basis (its creator left the Space) fails, counts and shows failing", async (ctx) => {
    if (!db.available) return ctx.skip();
    await db.pool.query(`DELETE FROM space_memberships WHERE space_id=$1 AND user_id=$2`, [HOME, OWNER]);
    const job = await queueAndDrain();
    expect(await jobRow(job)).toMatchObject({ status: "failed", error_code: "work_resource_owner_left" });
    expect(await runs(job)).toEqual([{ outcome: "failed", failure_code: "work_resource_owner_left" }]);
    expect(await failures()).toEqual([{ code: "work_resource_owner_left" }]);
  });

  it("a run error fails, counts, moves the scan state and shows failing in the center", async (ctx) => {
    if (!db.available) return ctx.skip();
    const scheduleBefore = await schedule();
    const job = await queueAndDrain();
    const row = await jobRow(job);
    expect(row.status).toBe("failed");
    const [run] = await runs(job);
    expect(run.outcome).toBe("failed");
    expect(run.failure_code).toBeTruthy();
    expect(await failures()).toEqual([{ code: run.failure_code }]);
    // The failed scan moves the channel's scan state (its last run), the backoff a stop never touches.
    expect(await schedule()).not.toBe(scheduleBefore);
    expect(await centerItem()).toMatchObject({ state: "failing", last_outcome: "failed" });
  });
});
