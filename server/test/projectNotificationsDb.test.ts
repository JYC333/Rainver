import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { createPersonalAssistantSession } from "../src/modules/agents/personalAssistant.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { OperationalAlertService } from "../src/modules/notifications/operationalAlerts.js";
import { notificationsModule } from "../src/modules/notifications/routeModule.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { ILinkClient } from "../src/modules/notifications/ilink.js";
import { emitProjectNotification, projectNotificationPreferences } from "../src/modules/notifications/projectDelivery.js";
import { registerProjectNotificationDelivery } from "../src/modules/notifications/projectDeliveryWorker.js";
import { tryWithSessionBoundAdvisoryLock } from "../src/db/advisoryLock.js";
import { WechatConnector, wechatDeliveryLock } from "../src/modules/notifications/wechatConnector.js";
import { JobWorker } from "../src/modules/jobs/worker.js";
import { PgJobQueueRepository } from "../src/modules/jobs/repository.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { withDbTransaction } from "../src/modules/routeUtils/common.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { saturateLockConnections } from "./support/lockSaturation.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);

describe("project notifications", () => {
  let home: string;
  let config: ServerConfig;
  let identity: { userId: string; spaceId: string };
  let projectId: string;
  let connector: WechatConnector;
  let ilink: ILinkClient;
  let outbound: Array<{ body: Record<string, unknown>; authorization: string | null }>;
  let activationReplies: unknown[];
  let sendResponse: Record<string, unknown>;
  let beforeSendReply: (() => Promise<void>) | undefined;

  beforeEach(async () => {
    if (!db.available) return;
    home = await mkdtemp(join(tmpdir(), "rainver-notifications-"));
    config = { ...loadConfig({}), rainverHome: home, databaseUrl: db.connectionUri };
    identity = { userId: randomUUID(), spaceId: randomUUID() };
    projectId = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space: identity.spaceId, owner: identity.userId, project: projectId, spaceType: "household" });
    outbound = [];
    activationReplies = [];
    sendResponse = { ret: 0 };
    beforeSendReply = undefined;
    ilink = new ILinkClient(async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/get_bot_qrcode")) return Response.json({ qrcode: "vendor-poll-key", qrcode_img_content: "https://weixin.qq.com/qr" });
      if (url.pathname.endsWith("/get_qrcode_status")) {
        expect(url.searchParams.get("qrcode")).toBe("vendor-poll-key");
        return Response.json({ status: "confirmed", bot_token: "private-bot-token", ilink_user_id: "my-wechat" });
      }
      if (url.pathname.endsWith("/getupdates")) return Response.json({ ret: 0, get_updates_buf: "cursor", msgs: [
        { message_type: 1, from_user_id: "my-wechat", context_token: "private-context" },
        { message_type: 1, from_user_id: "other-wechat", context_token: "wrong-context" },
      ] });
      if (!url.pathname.endsWith("/sendmessage")) throw new Error("Unexpected endpoint");
      const body = JSON.parse(String(init?.body));
      if (body.msg.client_id.startsWith("rainver-activation-")) {
        activationReplies.push(body.msg);
        return Response.json({ ret: 0 });
      }
      outbound.push({ body, authorization: new Headers(init?.headers).get("Authorization") });
      await beforeSendReply?.();
      return Response.json(sendResponse);
    });
    connector = new WechatConnector(db.pool, config, ilink);
  });

  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  async function bind() {
    const challenge = await connector.start(identity.userId);
    expect(challenge).not.toHaveProperty("qrcode");
    expect(await connector.poll(identity.userId, challenge.id)).toEqual({ status: "awaiting_message" });
    expect(await connector.refreshContext(identity.userId)).toEqual({ status: "connected" });
    return challenge;
  }

  async function publish(eventKey: string, dedupeKey = eventKey) {
    await withDbTransaction(db.pool, tx => emitProjectNotification(tx, {
      projectId, eventKey,
      alert: {
        kind: "briefing_changes", title: "Briefing updated", message: "Open Rainver",
        spaceId: identity.spaceId, userId: identity.userId, dedupeKey: dedupeKey + ":" + identity.userId,
      },
    }));
  }

  async function jobs() {
    const result = await db.pool.query<{ id: string; job_type: string; payload_json: Record<string, unknown> }>(
      "SELECT id,job_type,payload_json FROM jobs WHERE space_id=$1 AND job_type='project_notification_wechat' ORDER BY created_at,id",
      [identity.spaceId],
    );
    const registry = new JobHandlerRegistry();
    registerProjectNotificationDelivery(registry, config, ilink);
    return result.rows.map(row => ({
      id: row.id,
      payload: row.payload_json,
      run: (recipient = identity) => registry.dispatch({
        job_id: row.id, job_type: row.job_type, payload: row.payload_json, space_id: recipient.spaceId,
        user_id: recipient.userId, attempts: 1, max_attempts: 1, worker_id: "test-worker",
      }),
    }));
  }

  it("sends the daily digest's readable summary and link without storing preview text on the job", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    const digest = randomUUID();
    const item = randomUUID();
    await db.pool.query(`INSERT INTO information_digests
      (id,space_id,digest_type,project_id,digest_date,period_start_utc,period_end_utc,generated_at,created_at,updated_at)
      VALUES($1,$2,'project',$3,'2026-01-01','2026-01-01','2026-01-02',now(),now(),now())`, [digest, identity.spaceId, projectId]);
    await db.pool.query(`INSERT INTO source_items
      (id,space_id,owner_user_id,visibility,item_type,title,source_uri,first_seen_at,last_seen_at,content_state,retention_policy,created_at,updated_at)
      VALUES($1,$2,$3,'space_shared','external_url','Verified project update','https://example.test/update',now(),now(),'metadata_only','metadata_only',now(),now())`,
    [item, identity.spaceId, identity.userId]);
    await db.pool.query(`INSERT INTO source_item_annotations
      (id,space_id,source_item_id,status,domain_key,depth,genre,summary,topic_candidates_json,stance_polarity,
       stance_confidence,attempt_count,annotated_at,created_at,updated_at)
      VALUES($1,$2,$3,'succeeded','artificial_intelligence','analysis','explainer','The application window opened.','[]',
        'neutral',0,1,now(),now(),now())`, [randomUUID(), identity.spaceId, item]);
    await db.pool.query(`INSERT INTO information_digest_items
      (id,space_id,digest_id,source_item_id,section,position,quota_slot,score,created_at)
      VALUES($1,$2,$3,$4,'interest',0,'interest',1,now())`, [randomUUID(), identity.spaceId, digest, item]);
    await publish(`daily-digest:${digest}`);
    const [job] = await jobs();
    expect(Object.keys(job.payload)).toEqual(["delivery_id"]);
    expect(await job.run()).toEqual({ status: "accepted" });
    expect(outbound).toHaveLength(1);
    const sent = JSON.stringify(outbound[0]?.body);
    expect(sent).toContain("The application window opened.");
    expect(sent).toContain(`/projects/${projectId}/sources?tab=overview&date=2026-01-01`);
  });

  it("identifies an empty daily digest without inventing a preview", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    const digest = randomUUID();
    await db.pool.query(`INSERT INTO information_digests
      (id,space_id,digest_type,project_id,digest_date,period_start_utc,period_end_utc,status,generated_at,created_at,updated_at)
      VALUES($1,$2,'project',$3,'2026-01-01','2026-01-01','2026-01-02','empty',now(),now(),now())`,
    [digest, identity.spaceId, projectId]);
    await publish(`daily-digest:${digest}`);
    const [job] = await jobs();
    expect(await job.run()).toEqual({ status: "accepted" });
    const sent = JSON.stringify(outbound[0]?.body);
    expect(sent).toContain("项目每日简报");
    expect(sent).toContain("本期简报没有收录新条目");
    expect(sent).toContain(`/projects/${projectId}/sources?tab=overview&date=2026-01-01`);
  });

  it("reads the legacy personal session and currently authorized data without a WeChat binding", async () => {
    const personalSpace = randomUUID();
    const stranger = { userId: randomUUID(), spaceId: randomUUID() };
    await seedSpaceOwnerProject(db.pool, { space: stranger.spaceId, owner: stranger.userId, project: randomUUID() });
    await db.pool.query(
      "UPDATE spaces SET created_by_user_id=$1 WHERE id=$2", [stranger.userId, stranger.spaceId],
    );
    await db.pool.query(
      "INSERT INTO spaces (id,name,type,created_by_user_id,created_at,updated_at) VALUES ($1,'Personal','personal',$2,now(),now())",
      [personalSpace, identity.userId],
    );
    await db.pool.query(
      "INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())",
      [randomUUID(), personalSpace, identity.userId],
    );
    const repo = new PgSessionRepository(db.pool);
    const session = await createPersonalAssistantSession(db.pool, personalSpace, identity.userId);
    await repo.addWechatPersonalMessage(personalSpace, identity.userId, session.id, "Existing WeChat history");
    const roomHistory = await repo.createSession(identity.spaceId, identity.userId, { projectId, title: "Only Project" });
    await repo.addMessage(identity.spaceId, identity.userId, roomHistory.id, { role: "user", content: "Project history" });
    await db.pool.query(
      `INSERT INTO tasks (id,space_id,project_id,title,status,created_by_user_id,owner_user_id,visibility,created_at,updated_at)
       VALUES ($1,$2,$3,'Authorized task','ready',$4,$4,'space_shared',now(),now())`,
      [randomUUID(), identity.spaceId, projectId, identity.userId],
    );
    await publish("test:unbound-notification");
    await db.pool.query(
      `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,'member','active',now(),now())`,
      [randomUUID(), identity.spaceId, stranger.userId],
    );
    await new OperationalAlertService(db.pool).emit({
      kind: "briefing_changes", title: "Summary-only alert", message: "Hidden alert body",
      spaceId: identity.spaceId, userId: stranger.userId, projectId, dedupeKey: "test:summary-alert",
    });
    await db.pool.query(
      `UPDATE activity_records SET visibility='selected_users'
        WHERE space_id=$1 AND aggregate_key='operational_alert:test:summary-alert'`, [identity.spaceId],
    );
    await db.pool.query(
      `INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,
        granted_by_user_id,access_level,created_at,updated_at)
       SELECT $1,space_id,'activity',id,$3,$4,'summary',now(),now()
         FROM activity_records WHERE space_id=$2 AND aggregate_key='operational_alert:test:summary-alert'`,
      [randomUUID(), identity.spaceId, identity.userId, stranger.userId],
    );
    const app = buildModuleServer(config, [agentsModule, notificationsModule]);
    const base = "/api/v1/me/assistant";
    const read = (payload: object) => app.inject({ method: "POST", url: base + "/reads", payload });
    __setAuthIdentityForTests(identity);
    try {
      const conversation = await app.inject({ url: base, headers: { "x-space-id": stranger.spaceId } });
      expect(conversation.statusCode).toBe(200);
      expect(conversation.headers["cache-control"]).toContain("no-store");
      expect(conversation.json().messages.map((message: { content: string }) => message.content))
        .toEqual(["Existing WeChat history"]);
      expect(await repo.getSession(personalSpace, identity.userId, session.id)).toBeNull();
      expect((await app.inject({ url: base + "/model" })).json()).toMatchObject({ selection: { mode: "automatic" } });
      expect((await app.inject({ url: "/api/v1/me/connectors/wechat/model" })).json()).toMatchObject({ availability: "not_connected" });
      expect((await read({ kind: "tasks", query: "Research" })).body).toContain("Authorized task");
      const notices = await read({ kind: "notifications" });
      expect(notices.body).toContain("Briefing updated");
      expect(notices.body).toContain("Summary-only alert");
      expect(notices.body).not.toContain("Hidden alert body");
      expect((await read({ kind: "materials", query: "no such material" })).json()).toEqual({ items: [] });
      expect((await app.inject({ method: "POST", url: base + "/turns",
        payload: { text: "Injected target", request_id: randomUUID(), session_id: roomHistory.id },
      })).statusCode).toBe(422);
      await db.pool.query("UPDATE space_memberships SET status='inactive' WHERE space_id=$1 AND user_id=$2",
        [identity.spaceId, stranger.userId]);
      __setAuthIdentityForTests(stranger);
      expect((await app.inject({ url: base })).json().messages).toEqual([]);
      expect((await read({ kind: "tasks", query: "Research" })).body).not.toContain("Authorized task");
      expect((await read({ kind: "notifications" })).body).not.toContain("Briefing updated");
      __setAuthIdentityForTests(identity);
      await db.pool.query("UPDATE space_memberships SET status='inactive' WHERE space_id=$1 AND user_id=$2",
        [identity.spaceId, identity.userId]);
      expect((await read({ kind: "tasks", query: "Research" })).json()).toEqual({ items: [] });
      expect((await read({ kind: "notifications" })).json()).toEqual({ items: [] });
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
  });

  it("parses poll, cancel and preference JSON through the real gateway shell", async () => {
    const app = buildModuleServer(config, [notificationsModule]);
    __setAuthIdentityForTests(identity);
    const binding = "/api/v1/me/connectors/wechat/binding";
    const preferences = `/api/v1/projects/${projectId}/notification-preferences`;
    const headers = { "content-type": "application/json" };
    try {
      const poll = await app.inject({ method: "POST", url: binding + "/poll", headers,
        payload: JSON.stringify({ id: randomUUID(), pin: "1234" }) });
      expect(poll.statusCode).toBe(200);
      expect(poll.json()).toEqual({ status: "expired" });

      const challenge = await connector.start(identity.userId);
      const cancel = await app.inject({ method: "POST", url: binding + "/cancel", headers,
        payload: JSON.stringify({ id: challenge.id }) });
      expect(cancel.statusCode).toBe(200);
      expect(cancel.json()).toEqual({ status: "disconnected" });
      expect(await connector.poll(identity.userId, challenge.id)).toEqual({ status: "expired" });

      const put = await app.inject({ method: "PUT", url: preferences, headers, payload: '{"wechat":true}' });
      expect(put.statusCode).toBe(200);
      expect(await projectNotificationPreferences(db.pool, identity, projectId)).toEqual({ in_app: true, wechat: true });

      const invalid = await app.inject({ method: "PUT", url: preferences, headers, payload: '{"wechat":false' });
      expect(invalid.statusCode).toBe(422);
      expect(await projectNotificationPreferences(db.pool, identity, projectId)).toEqual({ in_app: true, wechat: true });
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
  });

  it.each([
    { reply: {}, status: "accepted" },
    { reply: { message_id: 42 }, status: "accepted" },
    { reply: { message_id: 42, errcode: 1 }, status: "failed" },
    { reply: { ret: 1 }, status: "failed" },
  ])("records the send response $reply as $status", async ({ reply, status }) => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("send-response");
    sendResponse = reply;
    const [queued] = await jobs();
    expect(await queued.run()).toEqual({ status });
    expect(await db.pool.query("SELECT status FROM project_notification_deliveries WHERE id=$1", [queued.payload.delivery_id]))
      .toMatchObject({ rows: [{ status }] });
    expect(await connector.state(identity.userId)).toEqual({ status: "connected" });
  });

  it("keeps a replacement binding when an older in-flight send expires", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("old-send");
    sendResponse = { errcode: -14 };
    let replacement: Promise<unknown> | undefined;
    beforeSendReply = async () => { replacement = bind(); };
    const [queued] = await jobs();
    expect(await queued.run()).toEqual({ status: "failed" });
    expect(replacement).toBeDefined();
    await replacement;
    expect(await connector.state(identity.userId)).toEqual({ status: "connected" });
  });

  it("sends the activation acknowledgement once per binding across concurrent and repeated checks", async () => {
    const challenge = await connector.start(identity.userId);
    await connector.poll(identity.userId, challenge.id);
    await Promise.all([connector.refreshContext(identity.userId), connector.refreshContext(identity.userId)]);
    await connector.refreshContext(identity.userId);
    expect(activationReplies).toEqual([expect.objectContaining({
      to_user_id: "my-wechat",
      context_token: "private-context",
      item_list: [{ type: 1, text_item: { text: "已连接 Rainver。现在可以开始个人对话，也可以在微信里查看和切换项目对话。" } }],
    })]);
  });

  it("uses one private binding, defaults to Inbox only, and deduplicates the external send", async () => {
    const anotherUser = randomUUID();
    const challenge = await connector.start(identity.userId);
    expect(await connector.poll(anotherUser, challenge.id)).toEqual({ status: "expired" });
    expect(await connector.cancel(anotherUser, challenge.id)).toEqual({ status: "disconnected" });
    const bound = await bind();
    expect(await connector.poll(identity.userId, bound.id)).toEqual({ status: "expired" });
    const secret = (await db.pool.query("SELECT secret_ref FROM personal_notification_connectors WHERE user_id=$1", [identity.userId])).rows[0].secret_ref;
    expect(secret).not.toContain("private-bot-token");
    expect(secret).not.toContain("private-context");
    expect(await projectNotificationPreferences(db.pool, identity, projectId)).toEqual({ in_app: true, wechat: false });
    await publish("default");
    expect(await jobs()).toHaveLength(0);
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await expect(projectNotificationPreferences(db.pool, { ...identity, userId: anotherUser }, projectId, true)).rejects.toMatchObject({ statusCode: 404 });
    await publish("event");
    await publish("event");
    const queue = await jobs();
    expect(queue).toHaveLength(1);
    expect(Object.keys(queue[0].payload)).toEqual(["delivery_id"]);
    expect(await queue[0].run()).toEqual({ status: "accepted" });
    expect(await queue[0].run()).toEqual({ status: "accepted" });
    expect(outbound).toHaveLength(1);
    expect(outbound[0]).toMatchObject({
      authorization: "Bearer private-bot-token",
      body: { msg: { to_user_id: "my-wechat", context_token: "private-context" } },
    });
    expect(JSON.stringify(outbound[0].body)).not.toContain("Briefing updated");
  });

  it("keeps Inbox notices after a vendor failure, opt-out, and replacement binding", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("failure");
    sendResponse = { ret: -14 };
    const [failed] = await jobs();
    expect(await failed.run()).toEqual({ status: "failed" });
    expect(await failed.run()).toEqual({ status: "failed" });
    expect(await connector.state(identity.userId)).toEqual({ status: "disconnected" });
    await publish("after-expiry");
    expect(await jobs()).toHaveLength(1);
    expect(await projectNotificationPreferences(db.pool, identity, projectId)).toEqual({ in_app: true, wechat: true });
    await bind();
    await publish("opt-out");
    const beforeOptOut = await jobs();
    await projectNotificationPreferences(db.pool, identity, projectId, false);
    expect(await beforeOptOut[1].run()).toEqual({ status: "skipped" });
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("replacement");
    const beforeReconnect = await jobs();
    await connector.disconnect(identity.userId);
    await bind();
    expect(await beforeReconnect[2].run()).toEqual({ status: "skipped" });
    expect(outbound).toHaveLength(1);
    const inbox = await db.pool.query("SELECT title,visibility,owner_user_id FROM activity_records WHERE space_id=$1 AND activity_type='operational_alert'", [identity.spaceId]);
    expect(inbox.rows).toHaveLength(4);
    expect(inbox.rows).toEqual(Array.from({ length: 4 }, () => ({
      title: "Briefing updated", visibility: "private", owner_user_id: identity.userId,
    })));
  });

  it("retries a failed eligibility query before attempting external delivery", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("preflight-query-failure");
    const [job] = await jobs();
    // The worker claims instance-wide; select this fixture ahead of older jobs.
    await db.pool.query("UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE id=$1", [job.id]);
    const registry = new JobHandlerRegistry();
    registerProjectNotificationDelivery(registry, config, ilink);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "delivery-test", ["project_notification_wechat"]);
    const accessSql = await import("../src/modules/access/contentAccessSql.js");
    {
      using eligibility = vi.spyOn(accessSql, "projectReadAccessSql").mockReturnValueOnce("1 / 0 = 0");
      expect(await worker.processOne()).toMatchObject({ status: "failed", job_id: job.id, error: "Project notification eligibility check failed" });
      expect(eligibility).toHaveBeenCalled();
    }
    const deliveryStatus = async () => (await db.pool.query(
      "SELECT status FROM project_notification_deliveries WHERE id=$1", [job.payload.delivery_id],
    )).rows[0]?.status;
    expect(await deliveryStatus()).toBe("queued");
    expect(outbound).toHaveLength(0);
    expect((await db.pool.query("SELECT attempts,max_attempts,scheduled_at>now() AS delayed FROM jobs WHERE id=$1", [job.id])).rows)
      .toEqual([{ attempts: 1, max_attempts: 3, delayed: true }]);
    await db.pool.query("UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE id=$1", [job.id]);
    expect(await worker.processOne()).toEqual({ status: "completed", job_id: job.id });
    expect(await deliveryStatus()).toBe("accepted");
    expect(await job.run()).toEqual({ status: "accepted" });
    expect(outbound).toHaveLength(1);
  });

  it("records a terminal failure when preflight exhausts the Job budget", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("preflight-exhaustion");
    const [job] = await jobs();
    const registry = new JobHandlerRegistry();
    registerProjectNotificationDelivery(registry, config, ilink);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "delivery-test", ["project_notification_wechat"]);
    const accessSql = await import("../src/modules/access/contentAccessSql.js");
    using eligibility = vi.spyOn(accessSql, "projectReadAccessSql").mockReturnValue("1 / 0 = 0");

    for (const attempt of [1, 2, 3]) {
      await db.pool.query("UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE id=$1", [job.id]);
      expect(await worker.processOne()).toMatchObject({ status: "failed", job_id: job.id });
      expect((await db.pool.query("SELECT status,attempts FROM jobs WHERE id=$1", [job.id])).rows)
        .toEqual([{ status: attempt < 3 ? "pending" : "failed", attempts: attempt }]);
    }
    expect(eligibility).toHaveBeenCalledTimes(3);
    expect((await db.pool.query("SELECT status FROM project_notification_deliveries WHERE id=$1", [job.payload.delivery_id])).rows)
      .toEqual([{ status: "failed" }]);
    expect(outbound).toHaveLength(0);
  });

  it.each(["lock acquisition", "eligibility query"])("closes an unsent delivery when its last session disconnects during %s", async (stage) => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("preflight-disconnect");
    const [job] = await jobs();
    await db.pool.query("UPDATE jobs SET attempts=max_attempts-1,scheduled_at='2020-01-01T00:00:00Z' WHERE id=$1", [job.id]);
    const registry = new JobHandlerRegistry();
    registerProjectNotificationDelivery(registry, config, ilink);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "delivery-test", ["project_notification_wechat"]);
    const { Client } = await import("pg");
    const query = Client.prototype.query;
    const failedStatement = stage === "lock acquisition"
      ? "SELECT pg_try_advisory_lock"
      : "UPDATE project_notification_deliveries d SET status='attempted'";
    using disconnect = vi.spyOn(Client.prototype, "query").mockImplementation(function (this: InstanceType<typeof Client>, sql: unknown, ...args: unknown[]) {
      if (typeof sql === "string" && sql.includes(failedStatement)) {
        return Reflect.apply(query, this, ["SELECT pg_terminate_backend(pg_backend_pid())"]);
      }
      return Reflect.apply(query, this, [sql, ...args]);
    } as typeof query);

    expect(await worker.processOne()).toMatchObject({ status: "failed", job_id: job.id });
    expect(disconnect.mock.calls.some(([sql]) => typeof sql === "string" && sql.includes(failedStatement))).toBe(true);
    expect((await db.pool.query("SELECT status FROM project_notification_deliveries WHERE id=$1", [job.payload.delivery_id])).rows)
      .toEqual([{ status: "failed" }]);
    expect(outbound).toHaveLength(0);
  });

  it("does not resend after iLink accepts a delivery whose result could not be saved", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("receipt-write-failure");
    const [job] = await jobs();
    await db.pool.query("UPDATE jobs SET scheduled_at='2020-01-01T00:00:00Z' WHERE id=$1", [job.id]);
    const registry = new JobHandlerRegistry();
    registerProjectNotificationDelivery(registry, config, ilink);
    const worker = new JobWorker(new PgJobQueueRepository(db.pool), registry, "delivery-test", ["project_notification_wechat"]);
    const { Client } = await import("pg");
    const query = Client.prototype.query;
    {
      using receipt = vi.spyOn(Client.prototype, "query").mockImplementation(function (this: InstanceType<typeof Client>, sql: unknown, ...args: unknown[]) {
        if (typeof sql === "string" && sql.includes("UPDATE project_notification_deliveries SET status=$2")) {
          return Reflect.apply(query, this, ["SELECT 1 / 0"]);
        }
        return Reflect.apply(query, this, [sql, ...args]);
      } as typeof query);
      expect(await worker.processOne()).toMatchObject({ status: "failed", job_id: job.id, error: expect.stringContaining("division by zero") });
      expect(receipt).toHaveBeenCalled();
    }

    const deliveryStatus = async () => (await db.pool.query(
      "SELECT status FROM project_notification_deliveries WHERE id=$1", [job.payload.delivery_id],
    )).rows[0]?.status;
    expect(await deliveryStatus()).toBe("attempted");
    expect(outbound).toHaveLength(1);
    expect(await job.run({ ...identity, userId: randomUUID() })).toEqual({ status: "skipped" });
    expect(await job.run({ ...identity, spaceId: randomUUID() })).toEqual({ status: "skipped" });
    expect(await worker.processOne()).toEqual({ status: "completed", job_id: job.id });
    expect(await deliveryStatus()).toBe("attempted");
    expect((await db.pool.query("SELECT status, attempts, result_json FROM jobs WHERE id=$1", [job.id])).rows)
      .toEqual([{ status: "completed", attempts: 2, result_json: { status: "attempted", outcome: "unknown" } }]);
    expect(outbound).toHaveLength(1);
  });

  it("defers a project notice before claiming it while the binding is locked", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("locked-binding");
    const [job] = await jobs();
    const deliveryStatus = async () => (await db.pool.query<{ status: string }>(
      "SELECT status FROM project_notification_deliveries WHERE id=$1",
      [job.payload.delivery_id],
    )).rows[0]?.status;
    const lock = await tryWithSessionBoundAdvisoryLock(db.pool, wechatDeliveryLock(identity.userId), async () => {
      await expect(job.run()).rejects.toThrow("wechat_delivery_busy");
      expect(await deliveryStatus()).toBe("queued");
      expect(outbound).toHaveLength(0);
    });
    expect(lock.acquired).toBe(true);
    await connector.disconnect(identity.userId);
    expect(await job.run()).toEqual({ status: "skipped" });
    expect(await deliveryStatus()).toBe("skipped");
    expect(outbound).toHaveLength(0);
  });

  it("keeps a project notice queued on its last attempt while no lock connection is free, then sends it once", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    await publish("lock-capacity");
    const [job] = await jobs();
    const deliveryStatus = async () => (await db.pool.query<{ status: string }>(
      "SELECT status FROM project_notification_deliveries WHERE id=$1", [job.payload.delivery_id])).rows[0]?.status;
    const free = await saturateLockConnections(db.pool, "outermost");
    try {
      await expect(job.run()).rejects.toMatchObject({ name: "JobDeferredError" });
      expect(await deliveryStatus()).toBe("queued");
      expect(outbound).toHaveLength(0);
    } finally { await free(); }
    expect(await job.run()).toEqual({ status: "accepted" });
    expect(await job.run()).toMatchObject({ status: "accepted" });
    expect(outbound).toHaveLength(1);
  });

  it("commits the Inbox pointer when the external queue savepoint rolls back", async () => {
    await bind();
    await projectNotificationPreferences(db.pool, identity, projectId, true);
    // The external event key exceeds the delivery column limit. The Inbox key is valid.
    await publish("x".repeat(256), "enqueue-failure");
    expect(await jobs()).toHaveLength(0);
    expect(await db.pool.query("SELECT id FROM project_notification_deliveries WHERE space_id=$1", [identity.spaceId]))
      .toMatchObject({ rowCount: 0 });
    expect(await db.pool.query("SELECT title FROM activity_records WHERE space_id=$1 AND activity_type='operational_alert'", [identity.spaceId]))
      .toMatchObject({ rows: [{ title: "Briefing updated" }] });
  });

  it("lets a viewer opt in and withholds queued egress after Project access is revoked", async () => {
    const reader = randomUUID();
    await seedSpaceMember(db.pool, { space: identity.spaceId, user: reader });
    await db.pool.query(
      `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), identity.spaceId, projectId, reader],
    );
    identity = { ...identity, userId: reader };
    await bind();
    expect(await projectNotificationPreferences(db.pool, identity, projectId, true)).toEqual({ in_app: true, wechat: true });
    await publish("access-change");
    const [queued] = await jobs();
    await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [projectId, reader]);
    expect(await queued.run()).toEqual({ status: "skipped" });
    expect(outbound).toHaveLength(0);
    await expect(projectNotificationPreferences(db.pool, identity, projectId)).rejects.toMatchObject({ statusCode: 404 });
  });
});
