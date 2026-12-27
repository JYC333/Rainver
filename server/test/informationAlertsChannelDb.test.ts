import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { registerInformationAlertDispatch } from "../src/modules/informationCenter/alerts/dispatch.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { SourceExtractionWorker } from "../src/modules/sources/extractionWorker.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { startMockUpstream, type MockUpstream } from "./support/mockUpstream.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real PostgreSQL with a local feed server (no real upstream, model or message): a Channel follow — a Source
// monitor's own topic, collected by its Channel's connector scan — alerts through the same rules as a planned follow.
// The Channel's first scan is its baseline and alerts nothing; a later scan's newly linked item alerts a topic or
// Source rule, or the owner proactively when it states a deadline within a week; a rescan, a paused rule or a stopped
// follow alerts nothing; two follows of the same Source alert the person once; quiet hours hold an ordinary alert and
// let an urgent one through; stopping the follow withdraws what still waits.

const HOME = "2c000000-0000-4000-8000-000000000001";
const OWNER = "2c000000-0000-4000-8000-000000000002";
const CONNECTOR = "2c000000-0000-4000-8000-000000000003";
const CONNECTION = "2c000000-0000-4000-8000-000000000004";
const CHANNEL_A = "2c000000-0000-4000-8000-000000000005";
const CHANNEL_B = "2c000000-0000-4000-8000-000000000006";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let app: FastifyInstance, config: ServerConfig, home: string, upstream: MockUpstream;
let entries: { guid: string; title: string }[] = [];
let upstreamDown = false;
let topicA = "", topicB = "";

const feed = () => `<?xml version="1.0"?><rss version="2.0"><channel><title>Calls</title>${entries.map(e =>
  `<item><title>${e.title}</title><link>https://calls.test/${e.guid}</link><guid>${e.guid}</guid><pubDate>Mon, 14 Dec 2026 09:00:00 GMT</pubDate><description>About ${e.guid}.</description></item>`).join("")}</channel></rss>`;
const send = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, ...(payload ? { payload, headers: { "idempotency-key": randomUUID() } } : {}) });
const rule = async (payload: Record<string, unknown>) => {
  const res = await send("POST", "/api/v1/me/information-center/alerts/rules", payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.rule as { id: string };
};
/** One real connection scan of a Channel: fetch the local feed, write items, link them, record the scan. */
async function scan(channel: string) {
  const job = randomUUID();
  await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
    [job, HOME, CONNECTION, JSON.stringify({ source_channel_id: channel })]);
  await expect(new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(job, HOME)).resolves.toMatchObject({ status: "succeeded" });
}
/** A connection scan of a Channel whose upstream fails: the job fails and records its run, not a success. */
async function failedScan(channel: string) {
  const job = randomUUID();
  await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
    [job, HOME, CONNECTION, JSON.stringify({ source_channel_id: channel })]);
  upstreamDown = true;
  try {
    await new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(job, HOME).catch(() => undefined);
  } finally {
    upstreamDown = false;
  }
  expect((await db.pool.query(`SELECT status FROM extraction_jobs WHERE id=$1`, [job])).rows[0].status).toBe("failed");
}
/** One history page of the Channel (a backfill observation of the feed under an approved plan). */
async function backfill(channel: string) {
  const plan = randomUUID(), job = randomUUID();
  await db.pool.query(`INSERT INTO source_backfill_plans (id,space_id,source_channel_id,origin,strategy_json,quota_policy_json,status,idempotency_key,created_at,updated_at)
     VALUES ($1,$2,$3,'user','{"max_items":20}'::jsonb,'{}'::jsonb,'running',$1,now(),now())`, [plan, HOME, channel]);
  await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
    [job, HOME, CONNECTION, JSON.stringify({ source_channel_id: channel, source_backfill_plan_id: plan, window: { max_items: 20 } })]);
  await new SourceExtractionWorker(db.pool, config, fixtureServerGuard).runPendingJob(job, HOME);
}
const deliveries = async () => (await db.pool.query<{ goal_id: string; reason: string; priority: string; status: string; withdrawn_reason: string | null; title: string }>(
  `SELECT d.goal_id, d.reason, d.priority, d.status, d.withdrawn_reason, si.title FROM information_alert_deliveries d JOIN source_items si ON si.id=d.source_item_id
    ORDER BY d.created_at, si.title`)).rows;
async function dispatchAll() {
  const registry = new JobHandlerRegistry();
  registerInformationAlertDispatch(registry, config);
  const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "alerts-channel-test", ["information_alert_dispatch"]);
  await db.pool.query(`UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE job_type='information_alert_dispatch' AND status='pending'`);
  for (let i = 0; i < 20; i++) { const r = await worker.processOne(); if (!r || r.status === "idle") break; }
}
const inbox = async () => (await db.pool.query(
  `SELECT title, content FROM activity_records WHERE owner_user_id=$1 AND payload_json->>'pointer_type'='information_alert' ORDER BY created_at`, [OWNER])).rows;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["information_alert_deliveries", "information_alert_rules", "information_alert_settings", "jobs", "activity_records", "scheduler_tasks",
    "extraction_jobs", "source_backfill_plans", "source_snapshots", "source_channel_item_links", "source_items", "source_goals", "source_channels", "source_connections",
    "source_provider_connectors", "source_providers", "source_connectors", "operation_idempotency", "space_memberships", "users", "spaces"], { cascade: true });
  home = await mkdtemp(join(tmpdir(), "rainver-alerts-channel-"));
  config = { ...loadConfig({}), rainverHome: home, artifactStorageRoot: join(home, "artifacts"), databaseUrl: db.connectionUri };
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Home','personal',now(),now())`, [HOME]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Owner','active',now(),now(),'owner-channel@test.invalid','system')`, [OWNER]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), HOME, OWNER]);
  await db.pool.query(`INSERT INTO source_connectors (id,connector_key,display_name,connector_type,ingestion_mode,status,capabilities_json,created_at,updated_at)
     VALUES ($1,'rss','RSS','external_feed','pull','active','{}'::jsonb,now(),now())`, [CONNECTOR]);
  const provider = randomUUID(), mapping = randomUUID();
  await db.pool.query(`INSERT INTO source_providers (id,provider_key,display_name,provider_kind,category,status,capabilities_json,created_at,updated_at)
     VALUES ($1,'generic_rss','RSS','generic','feed','active','{}'::jsonb,now(),now())`, [provider]);
  await db.pool.query(`INSERT INTO source_provider_connectors (id,provider_id,connector_id,status,priority,capabilities_json,created_at,updated_at)
     VALUES ($1,$2,$3,'active',0,'{}'::jsonb,now(),now())`, [mapping, provider, CONNECTOR]);
  await db.pool.query(
    `INSERT INTO source_connections (id,space_id,provider_connector_id,owner_user_id,name,status,visibility,capture_policy,trust_level,consent_json,policy_json,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Calls feed','active','private','reference_only','normal',$5::jsonb,'{"schema_version":1,"source_egress_class":"external_provider_allowed"}'::jsonb,'{}'::jsonb,now(),now())`,
    [CONNECTION, HOME, mapping, OWNER, JSON.stringify({ schema_version: 1, owner_user_id: OWNER, subject_user_ids: [OWNER], allowed_reader_user_ids: [], allowed_agent_ids: [], allow_space_admins: false, allow_external_model_egress: false })]);
  upstreamDown = false;
  upstream = await startMockUpstream((_req, res) => {
    if (upstreamDown) { res.writeHead(503, { "content-type": "text/plain" }); res.end("down"); return; }
    res.writeHead(200, { "content-type": "application/rss+xml" }); res.end(feed());
  });
  // Two Channels of the one Source (two monitors), each the Source monitor's own topic.
  for (const [channel, fingerprint] of [[CHANNEL_A, "fp-a"], [CHANNEL_B, "fp-b"]] as const) {
    await db.pool.query(
      `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,endpoint_url,query_json,provider_query_json,query_fingerprint,status,fetch_frequency,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,'feed',$6,'{}'::jsonb,'{}'::jsonb,$7,'active','daily',now(),now())`, [channel, HOME, CONNECTION, OWNER, `Monitor ${fingerprint}`, `${upstream.baseUrl}/feed`, fingerprint]);
  }
  const topic = async (channel: string) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,agent_id,runtime_profile_id,intent_json,budget_json,status,legacy_channel_id,compatibility_json,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'{"intent":"Calls","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,'running',$6,'{"scheduler_owner":"legacy","collector":"channel"}'::jsonb,now(),now())`,
      [id, HOME, OWNER, randomUUID(), randomUUID(), channel]);
    return id;
  };
  topicA = await topic(CHANNEL_A);
  topicB = await topic(CHANNEL_B);
  app = buildModuleServer(config, [informationCenterModule, systemActionsModule]);
  __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
  await upstream?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

describe("Information alerts on a Channel follow (real PG, local feed)", () => {
  it("baseline silent; new links alert the rule or an urgent deadline once across follows; rescans, paused rules and stopped follows never", async () => {
    if (!db.available) return;
    const topicRule = await rule({ kind: "topic", space_id: HOME, goal_id: topicA });
    // The Channel's first scan is its baseline: what the feed already holds alerts nothing.
    entries = [{ guid: "old", title: "Archive of calls" }];
    await scan(CHANNEL_A);
    expect(await deliveries()).toEqual([]);
    // A later scan: the newly linked item alerts the topic rule; the old one, matched again, does not.
    entries = [...entries, { guid: "grant", title: "Robotics grant call" }];
    await scan(CHANNEL_A);
    expect(await deliveries()).toEqual([expect.objectContaining({ goal_id: topicA, reason: "topic", priority: "normal", status: "queued", title: "Robotics grant call" })]);
    // The second follow of the same Source collects the same item later: still one alert for the person.
    await scan(CHANNEL_B); // B's first scan: baseline
    entries = [...entries, { guid: "ws", title: "Workshop notes" }];
    await scan(CHANNEL_B);
    await scan(CHANNEL_A);
    let rows = await deliveries();
    // "Workshop notes" matched topic A's rule (linked to A after B): one alert, whichever follow found it first.
    expect(rows.filter(r => r.title === "Workshop notes")).toHaveLength(1);
    expect(rows.filter(r => r.title === "Robotics grant call")).toHaveLength(1);
    // Quiet hours around now: the waiting ordinary alerts are held.
    const tz = "UTC", now = new Date();
    const hhmm = (d: Date) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
    await send("POST", "/api/v1/me/information-center/alerts/settings", {
      quiet_hours: { enabled: true, start: hhmm(new Date(now.getTime() - 3_600_000)), end: hhmm(new Date(now.getTime() + 3_600_000)), time_zone: tz }, urgent_during_quiet: true,
    });
    await dispatchAll();
    expect((await deliveries()).map(r => r.status)).toEqual(["held", "held"]);
    // Pausing the rule withdraws what it queued; a new ordinary item alerts nothing, while an urgent one (a deadline in
    // three days) alerts the owner proactively and passes quiet hours (urgent exception on).
    expect((await send("POST", `/api/v1/me/information-center/alerts/rules/${topicRule.id}`, { status: "paused" })).statusCode).toBe(200);
    expect((await deliveries()).map(r => r.withdrawn_reason)).toEqual(["rule_paused", "rule_paused"]);
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
    entries = [...entries, { guid: "plain", title: "Ordinary note" }, { guid: "deadline", title: `Fellowship applications close ${soon}` }, { guid: "later", title: "Weekly digest" }];
    await scan(CHANNEL_A);
    rows = await deliveries();
    expect(rows.some(r => r.title === "Ordinary note")).toBe(false);
    expect(rows.filter(r => r.title.startsWith("Fellowship"))).toEqual([expect.objectContaining({ reason: "deadline", priority: "high", status: "queued" })]);
    // A keyword rule added now alerts the next match, held during quiet hours.
    await rule({ kind: "keyword", keyword: "grant" });
    entries = [...entries, { guid: "grant2", title: "Second grant round" }];
    await scan(CHANNEL_A);
    await scan(CHANNEL_B); // the other follow of the same Source links it too: no second alert
    await dispatchAll();
    rows = await deliveries();
    expect(rows.filter(r => r.status === "sent").map(r => r.title)).toEqual([expect.stringMatching(/^Fellowship/)]);
    expect(rows.filter(r => r.status === "held").map(r => [r.title, r.reason])).toEqual([["Second grant round", "keyword"]]);
    // The Inbox pointer carries no title, address, topic or Source.
    expect(JSON.stringify(await inbox())).not.toMatch(/Fellowship|calls\.test|Calls feed|Monitor/);

    // Stopping the follow: what waits is withdrawn and a later scan alerts nothing.
    await db.pool.query(`UPDATE source_goals SET status='paused' WHERE id=ANY($1::varchar[])`, [[topicA, topicB]]);
    await db.pool.query(`UPDATE information_alert_deliveries SET due_at=now() WHERE status='held'`);
    await db.pool.query(`UPDATE jobs SET status='pending' WHERE job_type='information_alert_dispatch' AND status NOT IN ('succeeded','failed')`);
    await send("POST", "/api/v1/me/information-center/alerts/settings", { quiet_hours: { enabled: false, start: "22:00", end: "07:00", time_zone: tz } });
    await dispatchAll();
    expect((await deliveries()).filter(r => r.title === "Second grant round").map(r => [r.status, r.withdrawn_reason])).toEqual([["withdrawn", "follow_stopped"]]);
    entries = [...entries, { guid: "after", title: "Robotics grant after stop" }];
    await scan(CHANNEL_A);
    expect((await deliveries()).some(r => r.title === "Robotics grant after stop")).toBe(false);
  });

  it("a Source rule fires for the Channel's Source and is withdrawn once the Source is archived before sending", async () => {
    if (!db.available) return;
    await rule({ kind: "source", space_id: HOME, source_connection_id: CONNECTION });
    entries = [{ guid: "base", title: "Base" }];
    await scan(CHANNEL_A);
    // History read by a backfill links earlier material: never an alert.
    entries = [...entries, { guid: "history", title: "Older call from the archive" }];
    await backfill(CHANNEL_A);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM source_channel_item_links WHERE source_channel_id=$1`, [CHANNEL_A])).rows[0].n).toBe(2);
    expect(await deliveries()).toEqual([]);
    entries = [...entries, { guid: "next", title: "Next call" }];
    await scan(CHANNEL_A);
    expect(await deliveries()).toEqual([expect.objectContaining({ reason: "source", status: "queued", title: "Next call" })]);
    await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [CONNECTION]);
    await dispatchAll();
    expect(await deliveries()).toEqual([expect.objectContaining({ status: "withdrawn", withdrawn_reason: "access_lost" })]);
    expect(await inbox()).toEqual([]);
  });

  it("keeps the baseline through a failed first scan: the first successful scan alerts nothing, the next one does", async () => {
    if (!db.available) return;
    await rule({ kind: "topic", space_id: HOME, goal_id: topicA });
    entries = [{ guid: "old", title: "Archive of calls" }, { guid: "older", title: "Older archive" }];
    await failedScan(CHANNEL_A);
    // The failure recorded a run (the Channel's schedule moved) but no success.
    expect((await db.pool.query(`SELECT last_run_at IS NOT NULL AS ran, metadata_json ? 'succeeded_at' AS succeeded FROM scheduler_tasks WHERE task_type='source_channel_scan' AND task_key=$1`, [CHANNEL_A])).rows)
      .toEqual([{ ran: true, succeeded: false }]);
    await scan(CHANNEL_A);
    expect(await deliveries()).toEqual([]);
    // A later failure does not reset it: the next successful scan alerts its new link only.
    await failedScan(CHANNEL_A);
    entries = [...entries, { guid: "new", title: "New call for papers" }];
    await scan(CHANNEL_A);
    expect((await deliveries()).map(d => [d.title, d.reason])).toEqual([["New call for papers", "topic"]]);
  });
});
