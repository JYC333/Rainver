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
import { queueCollectionAlerts } from "../src/modules/informationCenter/alerts/queue.js";
import { registerInformationAlertDispatch } from "../src/modules/informationCenter/alerts/dispatch.js";
import { ILinkClient } from "../src/modules/notifications/ilink.js";
import { WechatConnector } from "../src/modules/notifications/wechatConnector.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { withDbTransaction } from "../src/modules/routeUtils/common.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real-Postgres coverage of alerts on a Project topic: a Project member's own topic rule alerts them about the
// Project's new result (and its use in the Project's Information tab), an outsider can neither name the topic nor be
// alerted through a keyword; losing the Project withdraws what still waits and un-names what was sent; WeChat, only
// when the person turned it on, carries one content-free reminder through a local stand-in for iLink.

const TEAM = "1f000000-0000-4000-8000-000000000001";
const PROJECT = "1f000000-0000-4000-8000-000000000002";
const OWNER = "1f000000-0000-4000-8000-000000000003";
const MEMBER = "1f000000-0000-4000-8000-000000000004";
const OWNER_HOME = "1f000000-0000-4000-8000-000000000005";
const MEMBER_HOME = "1f000000-0000-4000-8000-000000000006";
const OUTSIDER = "1f000000-0000-4000-8000-000000000007";
const OUTSIDER_HOME = "1f000000-0000-4000-8000-000000000008";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let app: FastifyInstance, config: ServerConfig, home: string, ilink: ILinkClient;
let feed = "", topic = "", binding = "";
let outbound: Record<string, unknown>[];

const as = (userId: string, spaceId: string) => __setAuthIdentityForTests({ spaceId, userId });
const send = (method: "GET" | "POST", url: string, payload?: Record<string, unknown>) =>
  app.inject({ method, url, ...(payload ? { payload, headers: { "idempotency-key": randomUUID() } } : {}) });

/** One collection of the Project topic: a new membership with a stated new publication, then its alerts queued. */
async function collected(title: string) {
  const id = randomUUID(), run = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,'space_shared','full',$4,'feed_entry',$5,$6,$6,'h0','paper.test',now(),now(),now(),'excerpt_saved','summary_only','A short summary','{}'::jsonb,now(),now())`,
    [id, TEAM, MEMBER, feed, title, `https://paper.test/${id}`]);
  await db.pool.query(
    `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,delivery_kind,associated_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v',$7,$7,'unjudged','new_publication',now(),now())`, [randomUUID(), TEAM, topic, id, feed, binding, run]);
  await withDbTransaction(db.pool, tx => queueCollectionAlerts(tx, { spaceId: TEAM, goalId: topic, goalRunId: run, insertedIds: [id], signals: null }));
  return id;
}
const deliveries = async () => (await db.pool.query(`SELECT user_id,status,withdrawn_reason,wechat_status FROM information_alert_deliveries ORDER BY created_at`)).rows;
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
    "source_goal_items", "source_goal_bindings", "source_goals", "source_items", "source_channels", "source_connections", "operation_idempotency",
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
  await db.pool.query(`UPDATE source_connections SET visibility='space_shared', project_id=$2 WHERE id=$1`, [feed, PROJECT]);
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

describe("Information alerts on a Project topic (real PG)", () => {
  it("alerts a Project member's own rule, never an outsider, stops on losing the Project, and sends WeChat only content-free", async () => {
    if (!db.available) return;
    // The outsider cannot name the Project's topic; their keyword rule never reaches its results.
    as(OUTSIDER, OUTSIDER_HOME);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "topic", space_id: TEAM, goal_id: topic })).statusCode).toBe(404);
    expect((await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "keyword", keyword: "robot" })).statusCode).toBe(201);
    // The Project member alerts on the Project's topic and turns WeChat on (bound through the local iLink stand-in).
    as(OWNER, OWNER_HOME);
    const rule = await send("POST", "/api/v1/me/information-center/alerts/rules", { kind: "topic", space_id: TEAM, goal_id: topic, urgent: true });
    expect(rule.statusCode, rule.body).toBe(201);
    expect(rule.json().data.rule).toMatchObject({ kind: "topic", goal_id: topic, target_name: "Following", available: true, urgent: true });
    const connector = new WechatConnector(db.pool, config, ilink);
    const challenge = await connector.start(OWNER);
    await connector.poll(OWNER, challenge.id);
    await connector.refreshContext(OWNER);
    expect((await send("POST", "/api/v1/me/information-center/alerts/settings", { wechat: true })).json().data.settings.channels).toMatchObject({ wechat: true, wechat_connected: true, email_available: false });

    await collected("Robot grasping benchmark");
    expect((await deliveries()).map(d => d.user_id)).toEqual([OWNER]);
    await dispatchAll();
    expect(await deliveries()).toEqual([{ user_id: OWNER, status: "sent", withdrawn_reason: null, wechat_status: "accepted" }]);
    // WeChat carried only the generic reminder: no title, address, topic, Source or Project.
    expect(outbound).toHaveLength(1);
    expect(JSON.stringify(outbound)).toContain("Information Center alert");
    expect(JSON.stringify(outbound)).not.toMatch(/grasping|paper\.test|Robot learning|Robots feed|Gripper study/);
    // The alerted result is used in the Project's Information tab and named on the person's Alerts.
    const scoped = await send("GET", `/api/v1/me/information-center/items?view=all&space_id=${TEAM}&project_id=${PROJECT}`);
    expect(scoped.json().items.map((i: { title: string }) => i.title)).toContain("Robot grasping benchmark");
    expect((await send("GET", "/api/v1/me/information-center/alerts")).json().alerts.map((a: { title: string }) => a.title)).toEqual(["Robot grasping benchmark"]);

    // Losing the Project: what still waits is withdrawn, nothing is sent over any channel, nothing is named.
    await collected("Robot grasping follow-up");
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [PROJECT, OWNER]);
    await dispatchAll();
    expect((await deliveries()).map(d => [d.status, d.withdrawn_reason])).toEqual([["sent", null], ["withdrawn", "access_lost"]]);
    expect(outbound).toHaveLength(1);
    const overview = (await send("GET", "/api/v1/me/information-center/alerts")).json();
    expect(overview.alerts).toEqual([]);
    // The sent one is counted, never named; the withdrawn one never reached them and is not listed at all.
    expect(overview.hidden_alerts).toBe(1);
    expect(overview.rules[0]).toMatchObject({ kind: "topic", available: false, goal_id: null, target_name: null });
    expect(JSON.stringify(overview)).not.toMatch(/grasping|Robot learning/);
    // A rule on a topic the person no longer reads alerts nothing more.
    await collected("Robot grasping third");
    expect((await deliveries())).toHaveLength(2);
    // The outsider was never alerted through their keyword.
    expect((await deliveries()).some(d => d.user_id === OUTSIDER)).toBe(false);
  });
});
