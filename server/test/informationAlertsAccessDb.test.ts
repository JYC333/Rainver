import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { queueChannelLinkAlerts, queueCollectionAlerts } from "../src/modules/informationCenter/alerts/queue.js";
import { registerInformationAlertDispatch } from "../src/modules/informationCenter/alerts/dispatch.js";
import { ILinkClient } from "../src/modules/notifications/ilink.js";
import { WechatConnector, wechatDeliveryLock } from "../src/modules/notifications/wechatConnector.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { withDbTransaction } from "../src/modules/routeUtils/common.js";
import { rollBackAndRelease, startInLockOrder } from "./support/lockWait.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real-Postgres coverage of alert and preference access on a shared Project topic. A Project member reads the topic,
// but not every Source it uses: another member's private Source can be neither named, weighted nor used for a rule,
// and a rule on it never fires. A Source rule matches only its own Source in a batch that carries several. A reader of
// the summary alone is never alerted by what only the body shows (a judgment, a change, an excerpt). Consent lost
// after queueing withdraws the alert before anything is sent. A WeChat reminder deferred by a busy delivery lock is
// resumed and sent exactly once, also when two workers race (local stand-in for iLink; no real message is sent).
// Every stage judges by one basis (`alerts/assess.ts`): editing a rule's keyword or urgent mark, or the quiet hours,
// re-judges what waits; a copy downgraded to its summary loses what only the body showed (freshness from a judgment or
// a change, an excerpt keyword, a deadline or the collector's urgency) at dispatch, in quiet hours, for WeChat and in
// the history; a WeChat reminder deferred by a busy lock into quiet hours waits for them to end. A Channel topic on a
// member's private Source is not the other members' to name or be alerted through.

const TEAM = "1e000000-0000-4000-8000-000000000001";
const PROJECT = "1e000000-0000-4000-8000-000000000002";
const OWNER = "1e000000-0000-4000-8000-000000000003";
const MEMBER = "1e000000-0000-4000-8000-000000000004";
const OWNER_HOME = "1e000000-0000-4000-8000-000000000005";
const MEMBER_HOME = "1e000000-0000-4000-8000-000000000006";
const OUTSIDER = "1e000000-0000-4000-8000-000000000007";
const OUTSIDER_HOME = "1e000000-0000-4000-8000-000000000008";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let app: FastifyInstance, config: ServerConfig, home: string, ilink: ILinkClient;
let feed = "", feed2 = "", priv = "", topic = "", binding = "";
let outbound: Record<string, unknown>[];

const as = (userId: string, spaceId: string) => __setAuthIdentityForTests({ spaceId, userId });
const send = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, ...(payload ? { payload, headers: { "idempotency-key": randomUUID() } } : {}) });

type Seeded = { source?: string; title: string; access?: "full" | "summary"; selection?: string; delivery?: string; excerpt?: string };
/** One collection of the Project topic: new memberships from the given Sources in one run, then its alerts queued. */
async function collected(...items: Seeded[]) {
  const run = randomUUID(), ids: string[] = [];
  for (const it of items) {
    const id = randomUUID();
    ids.push(id);
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared',$7,$4,'feed_entry',$5,$6,$6,'h0','paper.test',now(),now(),now(),'excerpt_saved','summary_only',$8,'{}'::jsonb,now(),now())`,
      [id, TEAM, MEMBER, it.source ?? feed, it.title, `https://paper.test/${id}`, it.access ?? "full", it.excerpt ?? "A short summary"]);
    await db.pool.query(
      `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,delivery_kind,associated_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'v',$7,$7,$8,$9,now(),now())`,
      [randomUUID(), TEAM, topic, id, it.source ?? feed, binding, run, it.selection ?? "unjudged", it.delivery ?? "new_publication"]);
  }
  await withDbTransaction(db.pool, tx => queueCollectionAlerts(tx, { spaceId: TEAM, goalId: topic, goalRunId: run, insertedIds: ids, signals: null }));
  return ids;
}
const deliveries = async (user?: string) => (await db.pool.query(
  `SELECT d.user_id,d.status,d.reason,d.withdrawn_reason,d.wechat_status,si.title FROM information_alert_deliveries d JOIN source_items si ON si.id=d.source_item_id
    WHERE $1::varchar IS NULL OR d.user_id=$1 ORDER BY d.created_at, si.title`, [user ?? null])).rows;
async function dispatchAll() {
  const registry = new JobHandlerRegistry();
  registerInformationAlertDispatch(registry, config, ilink);
  const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "alerts-project-test", ["information_alert_dispatch"]);
  await db.pool.query(`UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE job_type='information_alert_dispatch' AND status='pending'`);
  for (let i = 0; i < 10; i++) { const r = await worker.processOne(); if (!r || r.status === "idle") break; }
}

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["information_alert_deliveries", "information_alert_rules", "information_alert_settings", "personal_notification_connectors", "jobs", "activity_records",
    "source_goal_items", "source_goal_bindings", "source_goals", "scheduler_tasks", "source_channel_item_links", "source_items", "source_channels", "source_connections", "operation_idempotency",
    "project_members", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  home = await mkdtemp(join(tmpdir(), "rainver-alerts-"));
  config = { ...loadConfig({}), rainverHome: home, databaseUrl: db.connectionUri };
  const { now } = await seedSpaceOwnerProject(db.pool, { space: OWNER_HOME, owner: OWNER, project: randomUUID(), spaceType: "personal", spaceName: "Owner home" });
  await seedSpaceOwnerProject(db.pool, { space: MEMBER_HOME, owner: MEMBER, project: randomUUID(), spaceType: "personal", spaceName: "Member home" });
  await seedSpaceOwnerProject(db.pool, { space: OUTSIDER_HOME, owner: OUTSIDER, project: randomUUID(), spaceType: "personal", spaceName: "Outsider home" });
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Lab','team',$2,$2)`, [TEAM, now]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',$5,$5),($4,$2,$6,'member','active',$5,$5)`,
    [randomUUID(), TEAM, MEMBER, randomUUID(), now, OWNER]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Gripper study','active',$4,$4)`, [PROJECT, TEAM, MEMBER, now]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',$5,$5)`, [randomUUID(), TEAM, PROJECT, OWNER, now]);
  feed = await seedSourceConnection(db.pool, { spaceId: TEAM, ownerUserId: MEMBER, readers: [OWNER], name: "Robots feed" });
  feed2 = await seedSourceConnection(db.pool, { spaceId: TEAM, ownerUserId: MEMBER, readers: [OWNER], name: "Grippers feed" });
  // The member's private Source: used by the shared Project topic, read by nobody else.
  priv = await seedSourceConnection(db.pool, { spaceId: TEAM, ownerUserId: MEMBER, readers: [], name: "Member private inbox" });
  await db.pool.query(`UPDATE source_connections SET visibility='space_shared', project_id=$2 WHERE id=ANY($1::varchar[])`, [[feed, feed2], PROJECT]);
  await db.pool.query(`UPDATE source_connections SET visibility='private', project_id=$2 WHERE id=$1`, [priv, PROJECT]);
  const channel = randomUUID();
  await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'Robots channel','feed','active','daily',now(),now())`, [channel, TEAM, feed, MEMBER]);
  topic = randomUUID();
  await db.pool.query(
    `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'{"intent":"Robot learning","includes":[],"excludes":[]}'::jsonb,'{"requests_per_run":8,"items_per_source":20,"agent_attempts":2,"repair_attempts":2,"interval_seconds":86400}'::jsonb,'running',now())`,
    [topic, TEAM, MEMBER, PROJECT, randomUUID(), randomUUID()]);
  binding = randomUUID();
  await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [binding, TEAM, topic, feed, JSON.stringify({ source_connection_id: feed, source_channel_id: channel })]);
  for (const other of [feed2, priv]) {
    await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb)`,
      [randomUUID(), TEAM, topic, other, JSON.stringify({ source_connection_id: other, source_channel_id: channel })]);
  }
  outbound = [];
  ilink = new ILinkClient(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/get_bot_qrcode")) return Response.json({ qrcode: "poll-key", qrcode_img_content: "https://weixin.qq.com/qr" });
    if (url.pathname.endsWith("/get_qrcode_status")) return Response.json({ status: "confirmed", bot_token: "private-bot-token", ilink_user_id: "owner-wechat" });
    if (url.pathname.endsWith("/getupdates")) return Response.json({ ret: 0, get_updates_buf: "cursor", msgs: [{ message_type: 1, from_user_id: "owner-wechat", context_token: "private-context" }] });
    if (!url.pathname.endsWith("/sendmessage")) throw new Error("Unexpected endpoint");
    const body = JSON.parse(String(init?.body));
    if (!String(body.msg.client_id).startsWith("rainver-activation-")) outbound.push(body);
    return Response.json({ ret: 0 });
  });
  app = buildModuleServer(config, [informationCenterModule, systemActionsModule]);
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

async function connectWechat() {
  const connector = new WechatConnector(db.pool, config, ilink);
  const challenge = await connector.start(OWNER);
  await connector.poll(OWNER, challenge.id);
  await connector.refreshContext(OWNER);
  expect((await send("POST", "/api/v1/me/information-center/alerts/settings", { wechat: true })).json().data.settings.channels).toMatchObject({ wechat: true, wechat_connected: true });
}

describe("Information alert and preference access on a shared Project topic (real PG)", () => {
  it("never lets a Project member name, weight or be alerted through another member's private Source", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    // The Source the member shares with them works; the member's private one is not theirs to name.
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "source", space_id: TEAM, source_connection_id: feed })).statusCode).toBe(201);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "source", space_id: TEAM, source_connection_id: priv })).statusCode).toBe(404);
    expect((await send("POST", "/api/v1/me/information-center/recommendations/preferences", { target: "source", space_id: TEAM, id: priv, setting: "more" })).statusCode).toBe(404);
    expect((await send("POST", "/api/v1/me/information-center/recommendations/preferences", { target: "source", space_id: TEAM, id: feed, setting: "more" })).statusCode).toBe(200);
    // The follows read (what the Alerts dialog offers Sources from) never lists or names it either.
    // (it is listed for its collection health only, unnamed, as a Source the goal domain withholds is).
    const follows = (await send("GET", "/api/v1/me/information-center/follows")).json().follows as { goal_id: string; sources: { source_connection_id: string; name: string | null }[] }[];
    expect(follows.find(f => f.goal_id === topic)!.sources.filter(src => src.name !== null).map(src => src.source_connection_id)).toEqual([feed]);
    expect(follows.find(f => f.goal_id === topic)!.sources.find(src => src.source_connection_id === priv)).toMatchObject({ name: null });
    expect(JSON.stringify(follows)).not.toContain("Member private inbox");
    const prefs = (await send("GET", "/api/v1/me/information-center/recommendations/preferences")).json();
    expect(prefs.sources.map((s: { source_connection_id: string }) => s.source_connection_id)).not.toContain(priv);
    expect(JSON.stringify(prefs)).not.toContain("Member private inbox");
    // A rule on it from before (written straight to the table) is listed unnamed and unavailable, and never fires,
    // even for an item of that Source the person could otherwise see in the Project.
    await db.pool.query(`INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,urgent,target_space_id,source_connection_id,created_by,created_at,updated_at)
      VALUES ($1,$2,$3,'source','active',false,$4,$5,'person',now(),now())`, [randomUUID(), OWNER, OWNER_HOME, TEAM, priv]);
    const listed = (await send("GET", "/api/v1/me/information-center/alerts")).json().rules;
    expect(listed.find((r: { kind: string; available: boolean }) => r.kind === "source" && !r.available)).toMatchObject({ target_name: null, source_connection_id: null, space_id: null });
    expect(JSON.stringify(listed)).not.toContain("Member private inbox");
    await collected({ source: priv, title: "Inbox thread" });
    expect(await deliveries(OWNER)).toEqual([]);
  });

  it("matches a Source rule only to its own Source within one collection of several Sources", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "source", space_id: TEAM, source_connection_id: feed })).statusCode).toBe(201);
    await collected({ source: feed2, title: "Gripper paper" }, { source: feed, title: "Robot paper" }, { source: feed2, title: "Gripper dataset" });
    expect((await deliveries(OWNER)).map(d => [d.title, d.reason])).toEqual([["Robot paper", "source"]]);
  });

  it("never alerts a summary reader through a judgment, a change or an excerpt; the title alone still matches", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    for (const payload of [{ kind: "keyword", keyword: "milestone" }, { kind: "important_change" }]) {
      expect((await send("POST", "/api/v1/me/information-center/alerts/rules", payload)).statusCode).toBe(201);
    }
    await collected(
      { title: "Gripper review", access: "summary", selection: "important", delivery: "unknown_freshness", excerpt: "A milestone for grippers" },
      { title: "Gripper update", access: "summary", selection: "important", delivery: "evidenced_change" },
      { title: "Gripper notes", access: "summary", excerpt: "Reached a milestone" },
      { title: "Milestone reached", access: "summary" },
    );
    expect((await deliveries(OWNER)).map(d => [d.title, d.reason])).toEqual([["Milestone reached", "keyword"]]);
    // A topic rule alerts a summary reader about what is fresh by publication, never about what is fresh only because
    // of a judgment or a change they cannot see.
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "topic", space_id: TEAM, goal_id: topic })).statusCode).toBe(201);
    await collected(
      { title: "Hand review", access: "summary", selection: "important", delivery: "unknown_freshness" },
      { title: "Hand update", access: "summary", selection: "important", delivery: "evidenced_change" },
      { title: "Hand paper", access: "summary" },
    );
    expect((await deliveries(OWNER)).filter(d => d.title.startsWith("Hand")).map(d => [d.title, d.reason])).toEqual([["Hand paper", "topic"]]);
    await db.pool.query(`UPDATE information_alert_rules SET status='paused' WHERE kind='topic'`);
    // With the full copy the same kinds of result do alert (the change and the excerpt match).
    await collected(
      { title: "Arm update", selection: "important", delivery: "evidenced_change" },
      { title: "Arm notes", excerpt: "Another milestone" },
    );
    expect((await deliveries(OWNER)).filter(d => !d.title.startsWith("Hand")).map(d => [d.title, d.reason]).sort()).toEqual([["Arm notes", "keyword"], ["Arm update", "important_change"], ["Milestone reached", "keyword"]]);
  });

  it("withdraws a queued Source-rule alert when the Source's consent no longer admits the person, before any channel", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "source", space_id: TEAM, source_connection_id: feed })).statusCode).toBe(201);
    await connectWechat();
    await collected({ source: feed, title: "Robot paper" });
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}','[]'::jsonb) WHERE id=$1`, [feed]);
    await dispatchAll();
    expect(await deliveries(OWNER)).toEqual([expect.objectContaining({ status: "withdrawn", withdrawn_reason: "access_lost", wechat_status: null })]);
    expect(outbound).toEqual([]);
    expect((await db.pool.query(`SELECT 1 FROM activity_records WHERE owner_user_id=$1 AND payload_json->>'pointer_type'='information_alert'`, [OWNER])).rows).toEqual([]);
  });

  it("resumes a WeChat reminder deferred by a busy delivery lock and sends it once, also when two workers race", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "topic", space_id: TEAM, goal_id: topic })).statusCode).toBe(201);
    await connectWechat();
    await collected({ title: "Robot paper" });
    // Another delivery holds the person's WeChat lock: the Inbox pointer goes out, WeChat waits, the Job is deferred.
    const holder = await db.pool.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(hashtextextended($1::text,0))`, [wechatDeliveryLock(OWNER)]);
      await dispatchAll();
      expect(await deliveries(OWNER)).toEqual([expect.objectContaining({ status: "sent", wechat_status: "queued" })]);
      expect((await db.pool.query(`SELECT status FROM jobs WHERE job_type='information_alert_dispatch'`)).rows).toEqual([{ status: "pending" }]);
      expect(outbound).toEqual([]);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(hashtextextended($1::text,0))`, [wechatDeliveryLock(OWNER)]);
      holder.release();
    }
    // The retried Job resumes the reminder (the Inbox pointer is not repeated) and a later replay sends nothing more.
    await dispatchAll();
    expect(await deliveries(OWNER)).toEqual([expect.objectContaining({ status: "sent", wechat_status: "accepted" })]);
    expect(outbound).toHaveLength(1);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM activity_records WHERE owner_user_id=$1 AND payload_json->>'pointer_type'='information_alert'`, [OWNER])).rows[0].n).toBe(1);
    // Two workers racing on the same waiting reminder: exactly one send.
    await collected({ title: "Robot dataset" });
    const registry = new JobHandlerRegistry();
    registerInformationAlertDispatch(registry, config, ilink);
    const handler = registry.get("information_alert_dispatch")!;
    const job = (await db.pool.query(`SELECT * FROM jobs WHERE job_type='information_alert_dispatch' AND status='pending'`)).rows[0];
    const envelope = { job_id: job.id, space_id: job.space_id, user_id: job.user_id, job_type: job.job_type, attempts: 1, max_attempts: 3, worker_id: "racer", payload: job.payload_json };
    const results = await Promise.allSettled([handler(envelope), handler(envelope), handler(envelope)]);
    // A racer that found the lock busy is deferred; run it again as its retry would.
    if (results.some(r => r.status === "rejected")) await handler(envelope);
    expect(outbound).toHaveLength(2);
    expect((await deliveries(OWNER)).map(d => [d.title, d.wechat_status])).toEqual([["Robot paper", "accepted"], ["Robot dataset", "accepted"]]);
    expect(JSON.stringify(outbound)).not.toMatch(/Robot paper|Robot dataset|paper\.test|Robots feed|Gripper study/);
  });
});

const RULES = "/api/v1/me/information-center/alerts/rules";
const SETTINGS = "/api/v1/me/information-center/alerts/settings";
const hhmm = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString().slice(11, 16);
const quiet = (enabled: boolean) => send("POST", SETTINGS, { quiet_hours: { enabled, start: hhmm(-60), end: hhmm(60), time_zone: "UTC" } });
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
const ruleOf = async (payload: Record<string, unknown>) => {
  const res = await send("POST", RULES, payload);
  expect(res.statusCode, res.body).toBe(201);
  return res.json().data.rule.id as string;
};
const update = async (ruleId: string, payload: Record<string, unknown>) => expect((await send("POST", `${RULES}/${ruleId}`, payload)).statusCode).toBe(200);
const states = async () => (await db.pool.query<{ title: string; status: string; reason: string; priority: string; withdrawn_reason: string | null; wechat_status: string | null }>(
  `SELECT si.title, d.status, d.reason, d.priority, d.withdrawn_reason, d.wechat_status FROM information_alert_deliveries d JOIN source_items si ON si.id=d.source_item_id
    WHERE d.user_id=$1 ORDER BY d.created_at, si.title`, [OWNER])).rows;
const stateOf = async (title: string) => (await states()).find(d => d.title === title);
const toSummary = (titles: string[]) => db.pool.query(`UPDATE source_items SET access_level='summary' WHERE title=ANY($1::text[])`, [titles]);
async function withWechatLockHeld(run: () => Promise<void>) {
  const holder = await db.pool.connect();
  try {
    await holder.query(`SELECT pg_advisory_lock(hashtextextended($1::text,0))`, [wechatDeliveryLock(OWNER)]);
    await run();
  } finally {
    await holder.query(`SELECT pg_advisory_unlock(hashtextextended($1::text,0))`, [wechatDeliveryLock(OWNER)]);
    holder.release();
  }
}

describe("Information alerts judged by the latest rule and the person's current view at every stage (real PG)", () => {
  it("re-judges what a rule has waiting when its keyword or urgent mark changes, a pending WeChat reminder included", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    expect((await quiet(true)).statusCode).toBe(200);
    // A keyword edited away withdraws what it held; one still matching keeps waiting.
    const keyword = await ruleOf({ kind: "keyword", keyword: "milestone" });
    await collected({ title: "Milestone reached" }, { title: "Milestone results" });
    await dispatchAll();
    expect((await states()).map(d => d.status)).toEqual(["held", "held"]);
    await update(keyword, { keyword: "results" });
    expect(await stateOf("Milestone reached")).toMatchObject({ status: "withdrawn", withdrawn_reason: "rule_changed" });
    expect(await stateOf("Milestone results")).toMatchObject({ status: "held" });
    expect((await send("POST", `${RULES}/${keyword}/cancel`, {})).statusCode).toBe(200);
    // Removing the urgent mark from what is queued lets quiet hours hold it; marking it urgent again sends it now.
    const urgent = await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic, urgent: true });
    await collected({ title: "Robot paper" });
    expect(await stateOf("Robot paper")).toMatchObject({ status: "queued", priority: "high" });
    await update(urgent, { urgent: false });
    expect(await stateOf("Robot paper")).toMatchObject({ status: "queued", priority: "normal" });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ status: "held", priority: "normal" });
    await update(urgent, { urgent: true });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", priority: "high" });
    expect((await send("POST", `${RULES}/${urgent}/cancel`, {})).statusCode).toBe(200);
    // A WeChat reminder still waiting (its lock was busy) is never sent by an old keyword.
    expect((await quiet(false)).statusCode).toBe(200);
    await connectWechat();
    const dataset = await ruleOf({ kind: "keyword", keyword: "dataset" });
    await collected({ title: "Robot dataset" });
    await withWechatLockHeld(dispatchAll);
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "sent", wechat_status: "queued" });
    await update(dataset, { keyword: "survey" });
    await dispatchAll();
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    expect(outbound).toEqual([]);
  });

  it("skips a waiting WeChat reminder on pause, cancel, proactive off or WeChat off; resuming, re-creating or a retry never sends it", async () => {
    if (!db.available) return;
    // The member's own reminder still waiting: another person's, never touched by the owner's switches.
    as(MEMBER, MEMBER_HOME);
    await ruleOf({ kind: "keyword", keyword: "survey" });
    as(OWNER, OWNER_HOME);
    await connectWechat();
    const topicRule = await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic });
    const pointers = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM activity_records WHERE owner_user_id=$1 AND payload_json->>'pointer_type'='information_alert'`, [OWNER])).rows[0].n;
    // Paused, then resumed: the reminder stays skipped, the sent Inbox pointer stays in the history.
    await collected({ title: "Robot paper" });
    await withWechatLockHeld(dispatchAll);
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", wechat_status: "queued" });
    await update(topicRule, { status: "paused" });
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    await update(topicRule, { status: "active" });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    // Cancelled, then the same condition again (the same rule id): still skipped.
    await collected({ title: "Robot dataset" });
    await withWechatLockHeld(dispatchAll);
    expect((await send("POST", `${RULES}/${topicRule}/cancel`, {})).statusCode).toBe(200);
    expect(await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic })).toBe(topicRule);
    await dispatchAll();
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    // Proactive off, then on again (a stored proactive alert whose reminder waits).
    await collected({ title: "Robot gripper" });
    await withWechatLockHeld(dispatchAll);
    await db.pool.query(`UPDATE information_alert_deliveries d SET basis='proactive', rule_id=NULL, reason='deadline', priority='high' FROM source_items si
      WHERE si.id=d.source_item_id AND si.title='Robot gripper' AND d.user_id=$1`, [OWNER]);
    expect((await send("POST", SETTINGS, { proactive: false })).statusCode).toBe(200);
    expect((await send("POST", SETTINGS, { proactive: true })).statusCode).toBe(200);
    await dispatchAll();
    expect(await stateOf("Robot gripper")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    // WeChat off skips all the owner's waiting reminders, not the member's; turning it on again revives none.
    await collected({ title: "Robot survey" });
    await withWechatLockHeld(dispatchAll);
    await db.pool.query(`UPDATE information_alert_deliveries SET status='sent', sent_at=now(), wechat_status='queued' WHERE user_id=$1`, [MEMBER]);
    expect(await stateOf("Robot survey")).toMatchObject({ status: "sent", wechat_status: "queued" });
    expect((await send("POST", SETTINGS, { wechat: false })).statusCode).toBe(200);
    expect(await stateOf("Robot survey")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    expect((await deliveries(MEMBER)).map(d => [d.status, d.wechat_status])).toEqual([["sent", "queued"]]);
    expect((await send("POST", SETTINGS, { wechat: true })).statusCode).toBe(200);
    await dispatchAll();
    expect(await stateOf("Robot survey")).toMatchObject({ wechat_status: "skipped" });
    expect(outbound).toEqual([]);
    expect(await pointers()).toBe(4);
    // A new alert under the active rule still goes out on both channels, once.
    await collected({ title: "Robot notes" });
    await dispatchAll();
    expect(await stateOf("Robot notes")).toMatchObject({ status: "sent", wechat_status: "accepted" });
    expect(outbound).toHaveLength(1);
    expect(await pointers()).toBe(5);
  });

  it("re-judges at once what waits when the same condition again changes its urgent mark, reviving nothing withdrawn", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    await connectWechat();
    const first = await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic });
    await collected({ title: "Robot dataset" });
    await withWechatLockHeld(dispatchAll);
    expect((await send("POST", `${RULES}/${first}/cancel`, {})).statusCode).toBe(200);
    expect((await quiet(true)).statusCode).toBe(200);
    expect(await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic })).toBe(first);
    await collected({ title: "Robot paper" });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ status: "held", priority: "normal" });
    // Created again as urgent (urgent alerts pass quiet hours): the held one goes out now, not at the old window's end.
    expect(await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic, urgent: true })).toBe(first);
    expect(await stateOf("Robot paper")).toMatchObject({ status: "held", priority: "high" });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", priority: "high", wechat_status: "accepted" });
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "sent", wechat_status: "skipped" });
    expect(outbound).toHaveLength(1);
  });

  it("keeps the rule limit when a cancelled rule is created again; an active or paused one takes no new place", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    const old = await ruleOf({ kind: "keyword", keyword: "old" });
    expect((await send("POST", `${RULES}/${old}/cancel`, {})).statusCode).toBe(200);
    await db.pool.query(`INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,keyword,created_at,updated_at)
      SELECT gen_random_uuid()::varchar,$1,$2,'keyword','active','k'||n,now(),now() FROM generate_series(1,100) n`, [OWNER, OWNER_HOME]);
    const again = await send("POST", RULES, { kind: "keyword", keyword: "old" });
    expect(again.statusCode, again.body).toBe(409);
    expect(again.body).toContain("information_alert_rule_limit");
    const paused = (await db.pool.query(`SELECT id FROM information_alert_rules WHERE user_id=$1 AND keyword='k2'`, [OWNER])).rows[0].id;
    await update(paused, { status: "paused" });
    expect(await ruleOf({ kind: "keyword", keyword: "k1" })).toBeTruthy();
    expect(await ruleOf({ kind: "keyword", keyword: "k2" })).toBe(paused);
    const count = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM information_alert_rules WHERE user_id=$1 AND status<>'cancelled'`, [OWNER])).rows[0].n;
    expect(await count()).toBe(100);
    expect((await send("POST", `${RULES}/${paused}/cancel`, {})).statusCode).toBe(200);
    expect(await ruleOf({ kind: "keyword", keyword: "old" })).toBe(old);
    expect(await count()).toBe(100);
  });

  // Writers on separate connections with their own idempotency keys. The test holds the rule table in SHARE mode, so
  // each one reads (the same condition, the count) and then waits at its write; the second starts only once the first
  // waits there. One person's writers then run one after the other on the alert-writer fence.
  async function raced(...payloads: Record<string, unknown>[]) {
    const gate = await db.pool.connect();
    await gate.query("BEGIN");
    await gate.query("LOCK TABLE information_alert_rules IN SHARE MODE");
    let racing: Awaited<ReturnType<typeof startInLockOrder<Awaited<ReturnType<typeof send>>>>> = [];
    try { racing = await startInLockOrder(db.pool, payloads.map(payload => () => send("POST", RULES, payload))); } finally { await rollBackAndRelease(gate); }
    return Promise.all(racing.map(r => r.outcome));
  }
  const keywordRows = async (keyword: string) => (await db.pool.query(
    `SELECT id,status FROM information_alert_rules WHERE user_id=$1 AND lower(keyword)=lower($2) ORDER BY created_at`, [OWNER, keyword])).rows;

  it("keeps the rule limit and one rule per condition when one person's writes race on separate connections", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    // 99 rules and a cancelled one: resuming it and creating another at once leave 100, the second refused.
    const old = await ruleOf({ kind: "keyword", keyword: "old" });
    expect((await send("POST", `${RULES}/${old}/cancel`, {})).statusCode).toBe(200);
    await db.pool.query(`INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,keyword,created_at,updated_at)
      SELECT gen_random_uuid()::varchar,$1,$2,'keyword','active','k'||n,now(),now() FROM generate_series(1,99) n`, [OWNER, OWNER_HOME]);
    const [resumed, created] = await raced({ kind: "keyword", keyword: "old" }, { kind: "keyword", keyword: "new" });
    expect(resumed.statusCode, resumed.body).toBe(201);
    expect(resumed.json().data.rule.id).toBe(old);
    expect(created.statusCode, created.body).toBe(409);
    expect(created.body).toContain("information_alert_rule_limit");
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_alert_rules WHERE user_id=$1 AND status<>'cancelled'`, [OWNER])).rows[0].n).toBe(100);

    // The same condition created twice at once is one rule, the second request answered with it.
    await db.pool.query(`DELETE FROM information_alert_rules WHERE user_id=$1`, [OWNER]);
    const [first, second] = await raced({ kind: "keyword", keyword: "Tender" }, { kind: "keyword", keyword: "tender", urgent: true });
    expect([first.statusCode, second.statusCode]).toEqual([201, 201]);
    expect(second.json().data.rule).toMatchObject({ id: first.json().data.rule.id, urgent: true });
    expect(await keywordRows("tender")).toHaveLength(1);
  });

  it("refuses a keyword edited onto another rule's condition and reuses the live rule, not a cancelled one, for it", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    const alpha = await ruleOf({ kind: "keyword", keyword: "alpha" });
    const beta = await ruleOf({ kind: "keyword", keyword: "beta" });
    const clash = await send("POST", `${RULES}/${beta}`, { keyword: "ALPHA" });
    expect(clash.statusCode, clash.body).toBe(409);
    expect(clash.body).toContain("information_alert_rule_duplicate");
    // Once alpha is cancelled its keyword is free; creating it again is the edited rule, the cancelled one stays so.
    expect((await send("POST", `${RULES}/${alpha}/cancel`, {})).statusCode).toBe(200);
    await update(beta, { keyword: "alpha" });
    expect(await ruleOf({ kind: "keyword", keyword: "Alpha" })).toBe(beta);
    expect(await keywordRows("alpha")).toEqual([{ id: alpha, status: "cancelled" }, { id: beta, status: "active" }]);
  });

  it("refuses an edited keyword only when another active or paused rule has it in the same scope", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    // A second topic the person reads, on the same Project and Source.
    const other = randomUUID();
    await db.pool.query(
      `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
       SELECT $1,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,'{"intent":"Grippers","includes":[],"excludes":[]}'::jsonb,budget_json,status,now() FROM source_goals WHERE id=$2`, [other, topic]);
    await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) SELECT $1,space_id,$2,source_connection_id,spec_json FROM source_goal_bindings WHERE id=$3`,
      [randomUUID(), other, binding]);
    const inTopic = { kind: "keyword", space_id: TEAM, goal_id: topic };
    const inOther = { kind: "keyword", space_id: TEAM, goal_id: other };
    const edit = (id: string, keyword: string) => send("POST", `${RULES}/${id}`, { keyword });
    const anywhere = await ruleOf({ kind: "keyword", keyword: "delta" });
    const spare = await ruleOf({ kind: "keyword", keyword: "spare" });
    const here = await ruleOf({ ...inTopic, keyword: "alpha" });
    const near = await ruleOf({ ...inTopic, keyword: "near" });
    const there = await ruleOf({ ...inOther, keyword: "far" });
    // Another topic, or anywhere beside one topic, is another condition: the same keyword is allowed.
    expect((await edit(there, "ALPHA")).statusCode).toBe(200);
    expect((await edit(spare, "Alpha")).statusCode).toBe(200);
    expect((await edit(near, "Delta")).statusCode).toBe(200);
    // Its own keyword in another case is the rule itself.
    expect((await edit(here, "ALPHA")).statusCode).toBe(200);
    // The same scope: refused against an active rule (case-insensitive), and against a paused one.
    for (const [id, keyword] of [[near, "alpha"], [anywhere, "alpha"]] as const) {
      const clash = await edit(id, keyword);
      expect(clash.statusCode, clash.body).toBe(409);
      expect(clash.body).toContain("information_alert_rule_duplicate");
    }
    await update(here, { status: "paused" });
    expect((await edit(near, "alpha")).statusCode).toBe(409);
    // A cancelled one holds nothing.
    expect((await send("POST", `${RULES}/${here}/cancel`, {})).statusCode).toBe(200);
    expect((await edit(near, "alpha")).statusCode).toBe(200);
    expect((await db.pool.query(`SELECT goal_id, keyword, status FROM information_alert_rules WHERE user_id=$1 AND lower(keyword)='alpha' AND status<>'cancelled' ORDER BY goal_id NULLS FIRST`, [OWNER])).rows
      .map(r => [r.goal_id, r.keyword])).toEqual([[null, "Alpha"], ...[[topic, "alpha"], [other, "ALPHA"]].sort((a, b) => a[0]!.localeCompare(b[0]!))]);
  });

  it("drops body-derived freshness and priority once a copy is read only in summary, at dispatch, in quiet hours and in the history", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    const topicRule = await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic });
    // Fresh only through the judgment (important, freshness unknown) or a change on a new member: gone with the body.
    await collected(
      { title: "Hand review", selection: "important", delivery: "unknown_freshness" },
      { title: "Hand update", delivery: "evidenced_change" },
      { title: "Hand paper" },
    );
    expect((await states()).map(d => d.status)).toEqual(["queued", "queued", "queued"]);
    await toSummary(["Hand review", "Hand update", "Hand paper"]);
    await dispatchAll();
    expect((await states()).map(d => [d.title, d.status, d.withdrawn_reason])).toEqual([
      ["Hand paper", "sent", null], ["Hand review", "withdrawn", "evidence_unavailable"], ["Hand update", "withdrawn", "evidence_unavailable"]]);
    expect((await send("POST", `${RULES}/${topicRule}/cancel`, {})).statusCode).toBe(200);
    // A deadline only the excerpt states made it high: read in summary it is ordinary and quiet hours hold it; a
    // deadline the title states stays high and passes.
    expect((await quiet(true)).statusCode).toBe(200);
    await ruleOf({ kind: "keyword", keyword: "grant" });
    await collected({ title: "Grant call", excerpt: `Applications deadline ${inDays(3)}` });
    expect(await stateOf("Grant call")).toMatchObject({ status: "queued", priority: "high" });
    await toSummary(["Grant call"]);
    await collected({ title: `Grant deadline ${inDays(3)}`, access: "summary" });
    await dispatchAll();
    expect(await stateOf("Grant call")).toMatchObject({ status: "held", priority: "normal", reason: "keyword" });
    expect(await stateOf(`Grant deadline ${inDays(3)}`)).toMatchObject({ status: "sent", priority: "high" });
    // A change sent to a full reader, then read in summary: the history no longer names it, its reason or priority.
    expect((await quiet(false)).statusCode).toBe(200);
    await ruleOf({ kind: "important_change" });
    await collected({ title: "Arm update", selection: "important", delivery: "evidenced_change" });
    await dispatchAll();
    expect(await stateOf("Arm update")).toMatchObject({ status: "sent", reason: "important_change", priority: "high" });
    await toSummary(["Arm update"]);
    const overview = (await send("GET", "/api/v1/me/information-center/alerts")).json();
    // Withdrawn alerts are not listed; the summary copies show only what their title supports.
    expect(overview.alerts.map((a: { title: string; status: string; reason: string; priority: string }) => [a.title, a.status, a.reason, a.priority]).sort()).toEqual([
      ["Grant call", "sent", "keyword", "normal"], [`Grant deadline ${inDays(3)}`, "sent", "keyword", "high"], ["Hand paper", "sent", "topic", "normal"]]);
    expect(overview.hidden_alerts).toBe(1);
    expect(JSON.stringify(overview.alerts)).not.toMatch(/Arm update|important_change|Hand review|Hand update/);
  });

  it("defers a WeChat reminder whose busy-lock retry falls in quiet hours, lets an urgent one through, and sends each once", async () => {
    if (!db.available) return;
    as(OWNER, OWNER_HOME);
    const topicRule = await ruleOf({ kind: "topic", space_id: TEAM, goal_id: topic });
    await connectWechat();
    await collected({ title: "Robot paper" });
    await withWechatLockHeld(dispatchAll);
    expect(await stateOf("Robot paper")).toMatchObject({ status: "sent", wechat_status: "queued" });
    // The retry now falls in quiet hours: nothing goes out, the reminder still waits.
    expect((await quiet(true)).statusCode).toBe(200);
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ wechat_status: "queued" });
    expect(outbound).toEqual([]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM jobs WHERE job_type='information_alert_dispatch' AND status='pending'`)).rows[0].n).toBeGreaterThan(0);
    // Marked urgent (urgent alerts pass quiet hours): sent now, once.
    await update(topicRule, { urgent: true });
    await dispatchAll();
    expect(await stateOf("Robot paper")).toMatchObject({ wechat_status: "accepted" });
    expect(outbound).toHaveLength(1);
    // An ordinary one deferred into quiet hours resumes when they end, once, without repeating the Inbox pointer.
    await update(topicRule, { urgent: false });
    await collected({ title: "Robot dataset" });
    await withWechatLockHeld(dispatchAll);
    await dispatchAll();
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "held" });
    expect((await quiet(false)).statusCode).toBe(200);
    await dispatchAll();
    await dispatchAll();
    expect(await stateOf("Robot dataset")).toMatchObject({ status: "sent", wechat_status: "accepted" });
    expect(outbound).toHaveLength(2);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM activity_records WHERE owner_user_id=$1 AND payload_json->>'pointer_type'='information_alert'`, [OWNER])).rows[0].n).toBe(2);
    // And a busy-lock reminder whose retry is in quiet hours waits for their end rather than being dropped.
    await collected({ title: "Robot survey" });
    await withWechatLockHeld(dispatchAll);
    expect((await quiet(true)).statusCode).toBe(200);
    await dispatchAll();
    expect(await stateOf("Robot survey")).toMatchObject({ status: "sent", wechat_status: "queued" });
    expect((await quiet(false)).statusCode).toBe(200);
    await dispatchAll();
    expect(await stateOf("Robot survey")).toMatchObject({ wechat_status: "accepted" });
    expect(outbound).toHaveLength(3);
    expect(JSON.stringify(outbound)).not.toMatch(/Robot|paper\.test|Robots feed|Gripper study/);
  });

  it("never lets a Project member name or be alerted through a Channel topic on another member's private Source", async () => {
    if (!db.available) return;
    const channel = randomUUID(), channelTopic = randomUUID(), item = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'Inbox channel','feed','active','daily',now(),now())`, [channel, TEAM, priv, MEMBER]);
    await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,legacy_channel_id,compatibility_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'{"intent":"Inbox","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,'running',$7,'{"scheduler_owner":"legacy","collector":"channel"}'::jsonb,now(),now())`,
      [channelTopic, TEAM, MEMBER, PROJECT, randomUUID(), randomUUID(), channel]);
    // The Project member cannot name the topic for a rule or a preference, nor its Source.
    as(OWNER, OWNER_HOME);
    expect((await send("POST", RULES, { kind: "topic", space_id: TEAM, goal_id: channelTopic })).statusCode).toBe(404);
    expect((await send("POST", RULES, { kind: "source", space_id: TEAM, source_connection_id: priv })).statusCode).toBe(404);
    expect((await send("POST", "/api/v1/me/information-center/recommendations/preferences", { target: "topic", space_id: TEAM, id: channelTopic, setting: "more" })).statusCode).toBe(404);
    await ruleOf({ kind: "keyword", keyword: "inbox" });
    as(MEMBER, MEMBER_HOME);
    await ruleOf({ kind: "keyword", keyword: "inbox" });
    // A later scan (the baseline behind it) links a new item to the Channel: only its owner is alerted.
    await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,metadata_json,created_at,updated_at)
       VALUES ($1,'source_channel_scan',$2,'space',$3,$3,$4,'archived',$5::jsonb,now(),now())`, [randomUUID(), channel, TEAM, MEMBER, JSON.stringify({ succeeded_at: new Date().toISOString() })]);
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared','full',$4,'feed_entry','Inbox thread',$5,$5,'h0','paper.test',now(),now(),now(),'excerpt_saved','summary_only','A note','{}'::jsonb,now(),now())`,
      [item, TEAM, MEMBER, priv, `https://paper.test/${item}`]);
    await db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,match_reason,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'active',now(),'canonical_uri',now(),now())`, [randomUUID(), TEAM, channel, item]);
    await withDbTransaction(db.pool, tx => queueChannelLinkAlerts(tx, { spaceId: TEAM, channelId: channel, sourceItemId: item }));
    expect((await deliveries()).map(d => [d.user_id, d.title])).toEqual([[MEMBER, "Inbox thread"]]);
  });
});
