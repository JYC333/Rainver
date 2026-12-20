import { proposeGmailDelegation } from "../src/modules/sources/gmail/gmailDelegations.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { GmailApplicationUpdatesProposeInput, RainverPlugin } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { sourcesModule } from "../src/modules/sources/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { runsModule } from "../src/modules/runs/index.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { withTransaction } from "../src/db/tx.js";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";
import { PluginHost } from "../src/modules/plugins/host/index.js";
import { migrateOperationPlugin } from "../src/modules/plugins/operationMigrations.js";
import { pluginServiceFor } from "../src/modules/plugins/service.js";
import { __setGmailOAuthGuardForTests } from "../src/modules/sources/gmail/gmailOAuthTransport.js";
import { __setGmailProfileGuardForTests } from "../src/modules/sources/gmail/gmailOAuthFlow.js";
import { __setGmailSyncGuardForTests, syncGmailMailbox } from "../src/modules/sources/gmail/gmailMailboxSync.js";
import { __setGmailWatchGuardForTests } from "../src/modules/sources/gmail/gmailWatch.js";
import { __setGmailReadGuardForTests } from "../src/modules/sources/gmail/gmailMailReads.js";
import { changeGmailMailboxStatus } from "../src/modules/sources/gmail/gmailConnections.js";
import { gmailMonitoringStatus } from "../src/modules/sources/gmail/gmailMonitoringStatusTool.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { gmailSyncPollWantedSql, gmailSyncWantedSql } from "../src/modules/sources/gmail/gmailSyncRequests.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { endGmailDigestIn, startGmailDigestDelivery } from "../src/modules/sources/gmail/gmailDigests.js";
import { startDueApplicationCatchUps } from "../src/modules/sources/gmail/gmailApplicationCatchUp.js";
import { admitGrantedApplicationRun } from "../src/modules/sources/gmail/gmailGrantedApplicationUpdates.js";
import { proposeApplicationCardFor } from "./support/gmailTaskTarget.js";
import { proposalRevisionSql } from "../src/modules/proposals/proposalRevision.js";

/**
 * Real-PostgreSQL regressions for recovering authorization-lost ended shared Gmail application updates via
 * `schedule.update` (ADR 0034, ADR 0039 §2–3). Only Google OAuth/Gmail endpoints are stubbed at `globalThis.fetch`;
 * all database state, locks, Operation Core idempotency/audit, proposals, Project resource grants and Agent tool
 * dispatch run against real PostgreSQL.
 */
const db = useTestDatabase(import.meta.filename);
const CLIENT_ID = "gmail-recovery-client.apps.googleusercontent.com";
const READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const plugin = BUILT_IN_PLUGINS.find((p) => p.id === "phd_application") as RainverPlugin;

let config: ServerConfig;
let app: ReturnType<typeof buildModuleServer>;
let space: string, owner: string, peer: string, peer2: string, viewer: string, admin: string, outsider: string, project: string;

const google: { profileEmail: string; nextSub: string; historyId: number; messages: { id: string; threadId: string; internalDate: string; labelIds: string[] }[] } = {
  profileEmail: "owner@gmail.example", nextSub: "sub-1001", historyId: 1000, messages: [],
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const idToken = (sub: string) => `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.sig`;

async function stubGoogle(url: string): Promise<Response> {
  if (url === "https://oauth2.googleapis.com/token") {
    return json({ access_token: `ya29.access-${randomUUID()}`, expires_in: 3599, token_type: "Bearer", scope: `openid ${READONLY}`, id_token: idToken(google.nextSub), refresh_token: `1//refresh-${randomUUID()}` });
  }
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/watch") return json({ historyId: String(google.historyId), expiration: String(Date.now() + 7 * 86_400_000) });
  const parsed = new URL(url);
  if (parsed.pathname.endsWith("/profile")) return json({ emailAddress: google.profileEmail, historyId: String(google.historyId) });
  if (parsed.pathname.endsWith("/history")) return json({ history: [], historyId: String(google.historyId) });
  if (parsed.pathname.endsWith("/messages")) {
    return json({ messages: google.messages.map((m) => ({ id: m.id, threadId: m.threadId })), resultSizeEstimate: google.messages.length });
  }
  const msgMatch = parsed.pathname.match(/\/messages\/([^/]+)$/);
  if (msgMatch) {
    const found = google.messages.find((m) => m.id === msgMatch[1]);
    if (!found) return json({ error: { code: 404, message: "Not Found" } }, 404);
    return json({ id: found.id, threadId: found.threadId, labelIds: found.labelIds, internalDate: found.internalDate, payload: { headers: [] } });
  }
  throw new Error(`unexpected Google request ${url}`);
}

beforeAll(async () => {
  if (!db.available) return;
  expect(plugin?.operationManifest).toBeTruthy();
  await migrateOperationPlugin(db.pool, plugin);
});

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "credentials", "source_request_quota_state", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); peer = randomUUID(); peer2 = randomUUID();
  viewer = randomUUID(); admin = randomUUID(); outsider = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  await seedSpaceMember(db.pool, { space, user: peer2 });
  await seedSpaceMember(db.pool, { space, user: viewer });
  await seedSpaceMember(db.pool, { space, user: admin, role: "admin" });
  await seedSpaceMember(db.pool, { space, user: outsider });
  for (const [userId, role] of [[peer, "member"], [peer2, "member"], [viewer, "viewer"]] as const) {
    await db.pool.query(
      `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`,
      [randomUUID(), space, project, userId, role]);
  }
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-gmail-recovery-")),
    GMAIL_OAUTH_CLIENT_ID: CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule, proposalsModule, runsModule, contentAccessModule]);
  new PluginHost([plugin]).activate(app, config);
  await app.ready();
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, owner, {}));
  as(owner);
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  for (const set of [__setGmailOAuthGuardForTests, __setGmailProfileGuardForTests, __setGmailSyncGuardForTests, __setGmailReadGuardForTests, __setGmailWatchGuardForTests]) set(publicAddressGuard);
  Object.assign(google, { profileEmail: "owner@gmail.example", nextSub: "sub-1001", historyId: 1000, messages: [] });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => stubGoogle(String(url)));
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  for (const set of [__setGmailOAuthGuardForTests, __setGmailProfileGuardForTests, __setGmailSyncGuardForTests, __setGmailReadGuardForTests, __setGmailWatchGuardForTests]) set(null);
  vi.restoreAllMocks();
  await app?.close();
});

function as(userId: string) { __setAuthIdentityForTests({ spaceId: space, userId }); }
const action = (id: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `/api/v1/actions/${id}`, headers: { "idempotency-key": randomUUID() }, payload });
const query = (id: string, input: Record<string, unknown>) => app.inject({ method: "GET", url: `/api/v1/queries/${id}?input=${encodeURIComponent(JSON.stringify(input))}` });
const ok = async (response: Promise<{ statusCode: number; body: string; json(): any }>) => {
  const r = await response;
  expect(r.statusCode, r.body).toBe(200);
  return r.json().data;
};
const cardRevision = async (proposalId: string) =>
  (await db.pool.query<{ revision: string }>(`SELECT ${proposalRevisionSql("p")} AS revision FROM proposals p WHERE p.id=$1`, [proposalId])).rows[0]?.revision ?? null;
const accept = async (proposalId: string) => {
  const expected = await cardRevision(proposalId);
  return app.inject({ method: "POST", url: `/api/v1/proposals/${proposalId}/accept`, headers: { "idempotency-key": randomUUID() }, payload: expected ? { expected_revision: expected } : {} });
};

async function connect(enableRead = true): Promise<string> {
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: {} });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const res = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(res.headers.location)).searchParams.get("gmail")).toBe("connected");
  const id = (await db.pool.query(`SELECT id FROM gmail_connections WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [space])).rows[0].id as string;
  if (enableRead) await ok(action("source.gmail.connection.set_agent_read", { connection_id: id, enabled: true }));
  return id;
}

async function setupAgentHost() {
  const run = randomUUID(), agent = randomUUID(), session = randomUUID(), hostId = randomUUID();
  await seedRun(db.pool, { id: run, space, owner, agent, version: randomUUID() });
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, owner, project]);
  await db.pool.query(`UPDATE runs SET visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4 WHERE id=$1`, [run, owner, project, session]);
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='claude_code' WHERE agent_id=$1 AND is_default`, [agent]);
  await db.pool.query(`UPDATE runs SET runtime_key='claude_code',runtime_profile_snapshot_json=COALESCE(runtime_profile_snapshot_json,'{}'::jsonb)||jsonb_build_object('runtime_key','claude_code') WHERE id=$1`, [run]);
  await db.pool.query(`INSERT INTO session_conversation_backends (id,space_id,session_id,bound_by_user_id,agent_id,runtime_profile_id,runtime_key_snapshot,backend_mode_snapshot,
      model_name_snapshot,model_provider_id_snapshot,runtime_config_snapshot_json,runtime_policy_snapshot_json,session_config_json,participating,created_at,updated_at)
    SELECT $1,p.space_id,$2,$3,p.agent_id,p.id,p.runtime_key,p.backend_mode,p.model_name,p.model_provider_id,p.runtime_config_json,p.runtime_policy_json,
      $4::jsonb,true,now(),now() FROM agent_runtime_profiles p WHERE p.agent_id=$5 AND p.is_default`,
  [randomUUID(), session, owner, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-a", category: "model" }]), agent]);
  await seedServerHost(db.pool, { id: hostId, installations: { claude_code: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }] } });
  await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,claude_code,0,options}',$2::jsonb) WHERE id=$1`, [hostId, JSON.stringify({
    config_options: [{ id: "model", name: "Model", category: "model", type: "select", current_value: "synthetic-model-a", options: [{ value: "synthetic-model-a", name: "synthetic-model-a" }] }],
  })]);
  await db.pool.query(`UPDATE agent_runtime_profiles SET execution_host_id=$2,workspace_mode='managed',runtime_installation='managed:1.0.0' WHERE agent_id=$1 AND is_default`, [agent, hostId]);
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: owner });
  return { run, agent, session, hostId };
}

async function mainlineSession() {
  const room = (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0]!.id;
  const session = randomUUID();
  await db.pool.query(`DELETE FROM sessions WHERE room_id=$1`, [room]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  return { room, session };
}

async function limitedRoomSession(members: string[]) {
  const room = randomUUID(), session = randomUUID();
  await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,title,is_mainline,status,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,'Private Room',false,'active',$4,now(),now())`, [room, space, project, owner]);
  for (const userId of members) {
    await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), space, room, userId, userId === owner ? "owner" : "member"]);
  }
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  return { room, session };
}

const SCHEDULE_TOOLS = ["schedule.update", "schedule.set_status", "schedule.run_now", "monitoring.status.list", "source.gmail.monitoring.status", "project.resource_grant.list", "project.resource_grant.propose", "source.gmail.monitor.propose", "source.gmail.application_updates.project_create"];

async function turnIn(sourceRun: string, userId: string, sessionId: string, visibility: "private" | "selected_users", readers: string[] = []): Promise<AgentRunRecord> {
  const id = randomUUID();
  const source = (await db.pool.query(`SELECT agent_id,agent_version_id FROM runs WHERE id=$1`, [sourceRun])).rows[0];
  await seedRun(db.pool, { id, space, owner: userId, agent: source.agent_id, version: source.agent_version_id, existingAgent: true });
  const grants = SCHEDULE_TOOLS.map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: !action_id.endsWith(".list") && !action_id.endsWith(".status") }));
  await db.pool.query(`UPDATE runs SET visibility=$2,instructed_by_user_id=$3,owner_user_id=$3,project_id=$4,session_id=$5,status='running',
      permission_snapshot_json=jsonb_set(COALESCE(permission_snapshot_json,'{}'::jsonb),'{tool_grants}',$6::jsonb) WHERE id=$1`,
  [id, visibility, userId, project, sessionId, JSON.stringify(grants)]);
  if (visibility === "selected_users") {
    for (const reader of readers) {
      if (reader === userId) continue;
      await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
        VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), space, id, reader, userId]);
    }
  }
  return (await db.pool.query<AgentRunRecord>(`SELECT * FROM runs WHERE id=$1`, [id])).rows[0]!;
}

async function callTool(runRow: AgentRunRecord, name: string, args: Record<string, unknown>, idempotencyKey?: string) {
  return await new CliAgentToolTransport(config).call(runRow, { name, id: idempotencyKey ?? randomUUID(), arguments: args }) as any;
}

/** Confirms a shared application update rule as owner in `session`, returning its digest row. */
async function confirmSharedRule(sourceRun: string, sessionId: string, options: { effects?: GmailApplicationUpdatesProposeInput["effects"]; create_new?: true; includeSent?: boolean } = {}) {
  const ownerRoomRun = await turnIn(sourceRun, owner, sessionId, "selected_users", [owner, peer, peer2, viewer]);
  const drafted = await proposeApplicationCardFor(db.pool, config, ownerRoomRun.id, space, {
    ...(options.effects ? { effects: options.effects } : {}),
    ...(options.create_new ? { create_new: true } : {}),
  }, null);
  expect(drafted.modelResult.ok, JSON.stringify(drafted.modelResult)).toBe(true);
  const proposalId = drafted.modelResult.proposal_id as string;
  if (options.includeSent === false) {
    await db.pool.query(`UPDATE proposals SET payload_json=payload_json-'include_sent' WHERE id=$1`, [proposalId]);
  }
  as(owner);
  const acc = await accept(proposalId);
  expect(acc.statusCode, acc.body).toBe(200);
  const digestId = acc.json().data.result.digest_id as string;
  return (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digestId])).rows[0];
}

async function refuseConnection(connectionId: string) {
  await withTransaction(db.pool, async (tx) => {
    const row = (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0];
    await changeGmailMailboxStatus(tx, row, { status: "reauth_required", error: "invalid_grant" });
  });
}

const DAILY_0900 = { kind: "calendar" as const, times: ["09:00"], timezone: "Asia/Shanghai" };

it("lets a Project writer recover an authorization-lost ended shared rule with a daily ScheduleSpec under a live current-generation offer, keeps history & push, audits real operator, and keeps live in-place rescheduling and owner recovery working", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();

  // Owner confirms two independent shared application rules (frequent check, every ~3 min) with history on the first.
  const oldRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["under_review", "interview", "offer"] });
  const siblingRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["deadline"], create_new: true });
  const deliveryId = randomUUID();
  await db.pool.query(
    `INSERT INTO gmail_digest_deliveries (id,space_id,owner_user_id,digest_id,window_start,window_end,gap_before,status,created_at,finished_at) VALUES ($1,$2,$3,$4,now()-interval '2 hours',now()-interval '1 hour',false,'delivered',now()-interval '2 hours',now()-interval '1 hour')`,
    [deliveryId, space, owner, oldRule.id]);
  await db.pool.query(
    `INSERT INTO gmail_digest_mail_items (digest_id,google_message_id,space_id,owner_user_id,received_at,status,recorded_at,updated_at) VALUES ($1,'deadbeef01',$2,$3,now()-interval '90 minutes','done',now()-interval '90 minutes',now()-interval '90 minutes')`,
    [oldRule.id, space, owner]);

  // Google refuses the mailbox -> both rules end with gmail_reauth_required.
  await refuseConnection(connId);
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [oldRule.id])).rows[0]).toEqual({ status: "ended", last_error_code: "gmail_reauth_required" });

  // Owner reconnects Gmail (gen 2): reconnect alone MUST NOT auto-restart anything.
  await connect();
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE project_id=$1 AND status<>'ended'`, [project])).rows[0].n).toBe(0);

  // Owner explicitly offers the reconnected mailbox (gen 2) to the Project.
  as(owner);
  const offered = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "current", max_tasks: 3, max_runs_per_day: 2,
  }));
  const grantId = offered.grant.grant_id as string;

  // In the Project mainline, collaborator (peer) discovers the ended rules in shared status without mailbox leak or misleading text.
  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const statusList = (await listMonitoringStatus(db.pool, config, peerMainline.id, space, { categories: ["gmail_application_update"] })).modelResult as any;
  const discovered = statusList.items.find((item: any) => item.id === oldRule.id);
  expect(discovered).toMatchObject({ category: "gmail_application_update", id: oldRule.id, state: "ended", can_recover: true, owner: "other" });
  expect(discovered.next_step).toContain("schedule.update");
  expect(discovered.next_step).not.toContain("Only its owner");
  expect(JSON.stringify(statusList)).not.toContain("owner@gmail.example");

  const gmailStatus = (await gmailMonitoringStatus(db.pool, config, peerMainline.id, space)).modelResult as any;
  expect(gmailStatus.project_automations.find((r: any) => r.digest_id === oldRule.id)?.explanation).toContain("schedule.update");
  expect(JSON.stringify(gmailStatus)).not.toContain("owner@gmail.example");

  // Peer asks to change daily check to once a day at 09:00 Asia/Shanghai instead of every 3 minutes.
  const recovered = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(recovered.httpStatus, JSON.stringify(recovered.body)).toBe(200);
  const data = recovered.body.data;
  expect(data).toMatchObject({ ok: true, category: "gmail_application_update", status: "active", title: "Automatic application updates from Gmail", next_run_at: null, upcoming: [] });
  expect(data.id).not.toBe(oldRule.id);
  expect(data.owner_request).toBeUndefined();
  expect(data.confirmation).toBeUndefined();
  expect(JSON.stringify(recovered.body)).not.toContain("owner@gmail.example");

  // Replacement row has rebuilt_from_digest_id linked, daily catch-up schedule stored, original destination & effects preserved, old history intact.
  const newId = data.id as string;
  const newRow = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [newId])).rows[0];
  expect(newRow).toMatchObject({
    owner_user_id: owner, gmail_connection_id: connId, project_id: project, status: "active",
    notice_session_id: mainline.session, rebuilt_from_digest_id: oldRule.id, catch_up_schedule: DAILY_0900,
  });
  expect(newRow.effects.sort()).toEqual(["interview", "offer", "under_review"]);
  expect(newRow.catch_up_next_at).toBeTruthy();
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [oldRule.id])).rows[0].status).toBe("ended");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE id=$1`, [deliveryId])).rows[0].n).toBe(1);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_mail_items WHERE digest_id=$1`, [oldRule.id])).rows[0].n).toBe(1);

  // Sibling ended rule stays untouched and still discoverable (never silently replaced).
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [siblingRule.id])).rows[0].status).toBe("ended");

  // Real operator audit: use row + grant event record peer as responsible / actor.
  const use = (await db.pool.query(`SELECT * FROM project_resource_grant_uses WHERE subject_id=$1`, [newId])).rows[0];
  expect(use).toMatchObject({ grant_id: grantId, responsible_user_id: peer, status: "active" });
  const event = (await db.pool.query(`SELECT event,actor_user_id FROM project_resource_grant_events WHERE use_id=$1 AND event='task_created'`, [use.id])).rows[0];
  expect(event).toEqual({ event: "task_created", actor_user_id: peer });

  // Mailbox is now off 3-minute polling (poll_wanted = false) while push/new-mail sync stays wanted (wanted = true).
  const syncFlags = (await db.pool.query(`SELECT ${gmailSyncWantedSql("$1")} AS wanted, ${gmailSyncPollWantedSql("$1")} AS poll_wanted`, [connId])).rows[0];
  expect(syncFlags).toEqual({ wanted: true, poll_wanted: false });

  // Shared status now shows the live replacement and drops oldRule from ended list; fault history owed count drops from 2 to 1 (siblingRule still owed).
  const afterList = (await listMonitoringStatus(db.pool, config, peerMainline.id, space, { categories: ["gmail_application_update"] })).modelResult as any;
  expect(afterList.items.find((item: any) => item.id === newId)).toMatchObject({ state: "active", owner: "other" });
  expect(afterList.items.find((item: any) => item.id === oldRule.id)).toBeUndefined();
  expect(afterList.items.find((item: any) => item.id === siblingRule.id)).toMatchObject({ state: "ended", can_recover: true });

  // Live replacement rule still reschedules IN PLACE with arbitrary ScheduleSpec (interval / weekdays / cron / once).
  const revBefore = newRow.schedule_revision as number;
  const inPlace = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: newId, schedule: { kind: "interval", every_minutes: 180 } });
  expect(inPlace.httpStatus, JSON.stringify(inPlace.body)).toBe(200);
  expect(inPlace.body.data.id).toBe(newId);
  const afterInPlace = (await db.pool.query(`SELECT schedule_revision,catch_up_schedule FROM gmail_digests WHERE id=$1`, [newId])).rows[0];
  expect(afterInPlace.schedule_revision).toBe(revBefore + 1);
  expect(afterInPlace.catch_up_schedule).toMatchObject({ kind: "interval", every_minutes: 180 });

  // Owner can ALSO recover siblingRule directly under their own live current-generation Project offer, and it passes run admission!
  const ownerMainline = await turnIn(ownerRun, owner, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const ownerRecovered = await callTool(ownerMainline, "schedule.update", {
    category: "gmail_application_update", id: siblingRule.id,
    schedule: { kind: "calendar", times: ["08:30"], timezone: "UTC", weekdays: [1, 3, 5] },
  });
  expect(ownerRecovered.httpStatus, JSON.stringify(ownerRecovered.body)).toBe(200);
  const ownerNewId = ownerRecovered.body.data.id as string;
  expect(ownerNewId).not.toBe(siblingRule.id);
  expect(ownerRecovered.body.data.confirmation).toBeUndefined();
  const ownerDigest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [ownerNewId])).rows[0];
  expect(ownerDigest.rebuilt_from_digest_id).toBe(siblingRule.id);
  const runAdmit = await withTransaction(db.pool, (tx) => admitGrantedApplicationRun(tx, ownerDigest));
  expect(runAdmit.state).toBe("admitted");

  // Once both ended rules are replaced, owner's connection reports 0 rules needing a new card and faults next_step === 'none'.
  as(owner);
  const connView = (await app.inject({ method: "GET", url: "/api/v1/sources/gmail/connections" })).json().connections[0];
  expect(connView.application_updates_need_new_card).toBe(0);
  expect(connView.faults.every((f: any) => f.next_step === "none")).toBe(true);
});

it("serializes concurrent recoveries and replays so the same ended target is replaced at most once", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();
  const oldRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["interview"] });
  await refuseConnection(connId);
  await connect();
  as(owner);
  await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future", max_tasks: 5,
  }));

  // Draft a stale owner rebuild card BEFORE concurrent recovery to ensure stale cards cannot double-replace either.
  const ownerMainline = await turnIn(ownerRun, owner, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const staleCard = await proposeApplicationCardFor(db.pool, config, ownerMainline.id, space, { digest_id: oldRule.id }, null);
  expect(staleCard.modelResult.ok).toBe(true);

  const peer1Run = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const peer2Run = await turnIn(ownerRun, peer2, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const key1 = randomUUID(), key2 = randomUUID();

  // Two writers race to recover the exact same ended target concurrently.
  const [r1, r2] = await Promise.all([
    callTool(peer1Run, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 }, key1),
    callTool(peer2Run, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 }, key2),
  ]);
  const statuses = [r1.httpStatus, r2.httpStatus].sort();
  expect(statuses).toEqual([200, 409]);
  const winner = r1.httpStatus === 200 ? { res: r1, run: peer1Run, key: key1 } : { res: r2, run: peer2Run, key: key2 };
  const loser = r1.httpStatus === 409 ? r1 : r2;
  expect(JSON.stringify(loser.body)).toContain("gmail_digest_already_replaced");

  // Exactly ONE replacement exists in DB.
  const replacements = (await db.pool.query(`SELECT id FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [oldRule.id])).rows;
  expect(replacements).toHaveLength(1);
  expect(replacements[0].id).toBe(winner.res.body.data.id);

  // Replaying the winner's exact idempotency key returns the stored receipt without creating a second replacement.
  const replayed = await callTool(winner.run, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 }, winner.key);
  expect(replayed.httpStatus, JSON.stringify(replayed.body)).toBe(200);
  expect(replayed.body.data.id).toBe(winner.res.body.data.id);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [oldRule.id])).rows[0].n).toBe(1);

  // A new call on the already-replaced target fails cleanly.
  const again = await callTool(peer1Run, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(again.httpStatus).toBe(409);
  expect(JSON.stringify(again.body)).toContain("gmail_digest_already_replaced");

  // Accepting the stale owner card drafted earlier also fails cleanly (never double-replaces).
  as(owner);
  const staleAccept = await accept(staleCard.modelResult.proposal_id as string);
  expect(staleAccept.statusCode).toBe(409);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [oldRule.id])).rows[0].n).toBe(1);
});

it("refuses stale-generation or exceeded offers directly, sends a private owner request instead, rechecks on approval and continues without switching accounts", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();
  const oldRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["interview", "offer"] });

  // Owner offered mailbox on gen 1 BEFORE refusal/reconnect.
  as(owner);
  const gen1Offer = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future",
  }));
  expect(gen1Offer.grant.status).toBe("active");

  // Google refuses -> owner reconnects (gen 2) WITHOUT updating/re-offering the Project grant!
  await refuseConnection(connId);
  await connect();
  const connGen = (await db.pool.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [connId])).rows[0]!.generation;
  expect(connGen).toBeGreaterThan(1);

  // The same scope on an earlier generation must not return already_granted.
  const own = await turnIn(ownerRun, owner, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const renewed = await callTool(own, "project.resource_grant.propose", { resource_kind: "gmail_mailbox", purposes: ["application_update"], member_scope: "future" });
  expect(renewed.body.data).toMatchObject({ state: "pending", proposal_id: expect.any(String) });

  // Peer calls schedule.update on oldRule: MUST NOT reuse gen-1 grant! Must send private owner_request!
  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const status = (await listMonitoringStatus(db.pool, config, peerMainline.id, space, { categories: ["gmail_application_update"] })).modelResult as any;
  expect(status.items.find((row: any) => row.id === oldRule.id)).toMatchObject({ state: "needs_owner" });
  const reqKey = randomUUID();
  const requested = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 }, reqKey);
  expect(requested.httpStatus, JSON.stringify(requested.body)).toBe(200);
  expect(requested.body.data).toMatchObject({ id: oldRule.id, status: "ended", owner_request: { request_id: expect.any(String), status: "pending" } });
  expect(requested.body.data.explanation).toContain("before it was reconnected");
  expect(JSON.stringify(requested.body)).not.toContain("owner@gmail.example");
  const requestId = requested.body.data.owner_request.request_id as string;

  // Verify the private request card is owner-only, carries gen 2 (grant_id: null) and rebuilds_digest_id.
  const prop = (await db.pool.query(`SELECT owner_user_id,visibility,payload_json FROM proposals WHERE id=$1`, [requestId])).rows[0];
  expect(prop).toMatchObject({ owner_user_id: owner, visibility: "private" });
  expect(prop.payload_json).toMatchObject({
    grant_id: null, resource_generation: connGen, requested_by_user_id: peer, exceeded: ["no_grant"],
    operation: { kind: "gmail_application_update.create", rebuilds_digest_id: oldRule.id, notice_session_id: mainline.session },
  });

  // A separate superseded request is history, never a pending approval.
  const obsolete = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: oldRule.id,
    schedule: { kind: "calendar", times: ["07:00"], timezone: "Etc/UTC" } });
  const obsoleteId = obsolete.body.data.owner_request.request_id;
  expect(obsoleteId).not.toBe(requestId);
  await db.pool.query("UPDATE proposals SET status='superseded' WHERE id=$1", [obsoleteId]);
  const history = (await callTool(peerMainline, "project.resource_grant.list", {})).body.data.requests;
  expect(history.find((row: any) => row.request_id === obsoleteId).status).toBe("expired");
  expect(history.filter((row: any) => row.status === "pending").map((row: any) => row.request_id)).toEqual([requestId]);

  // Retrying while pending (even with a different tool call id) deduplicates to the same pending request_id.
  const retried = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(retried.httpStatus).toBe(200);
  expect(retried.body.data.owner_request.request_id).toBe(requestId);

  // Peer and admin cannot accept the owner's private request card (404).
  as(peer); expect((await accept(requestId)).statusCode).toBe(404);
  as(admin); expect((await accept(requestId)).statusCode).toBe(404);

  // Owner approves the request -> automatically creates replacement with rebuild link and daily schedule, attributed to peer!
  as(owner);
  const approved = await accept(requestId);
  expect(approved.statusCode, approved.body).toBe(200);
  const createdId = approved.json().data.result.digest_id as string;
  const createdDigest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [createdId])).rows[0];
  expect(createdDigest).toMatchObject({ status: "active", rebuilt_from_digest_id: oldRule.id, notice_session_id: mainline.session, catch_up_schedule: DAILY_0900 });
  const approvedUse = (await db.pool.query(`SELECT responsible_user_id,request_proposal_id,grant_id FROM project_resource_grant_uses WHERE subject_id=$1`, [createdId])).rows[0];
  expect(approvedUse).toEqual({ responsible_user_id: peer, request_proposal_id: requestId, grant_id: null });

  // Replaying peer's original schedule.update receipt after approval still succeeds cleanly without creating anything new.
  const replayAfterApproval = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 }, reqKey);
  expect(replayAfterApproval.httpStatus).toBe(200);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [oldRule.id])).rows[0].n).toBe(1);

  // Scope boundary checks on a current-generation offer: item_progress (not in default outputs), inbox-only read_scope, task_ids, member_scope, max_tasks all trigger private owner_request!
  const itemRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["submission_received", "item_progress"], create_new: true });
  await refuseConnection(connId);
  await connect();
  // Create a Project board task for task_ids test.
  const taskId = randomUUID();
  await db.pool.query(`INSERT INTO tasks (id,space_id,project_id,title,status,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,'PhD Tracking','ready',$4,now(),now())`, [taskId, space, project, owner]);
  as(owner);
  await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "selected", member_user_ids: [peer2],
    task_ids: [taskId], read_scope: { mail: "inbox" }, outputs: null,
  }));
  const limited = (await gmailMonitoringStatus(db.pool, config, peerMainline.id, space)).modelResult as any;
  expect(limited.project_automations.find((row: any) => row.digest_id === itemRule.id)).not.toHaveProperty("can_recover");
  const exceededRes = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: itemRule.id, schedule: DAILY_0900 });
  expect(exceededRes.httpStatus, JSON.stringify(exceededRes.body)).toBe(200);
  expect(exceededRes.body.data.owner_request).toMatchObject({ status: "pending" });
  const exceededPayload = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [exceededRes.body.data.owner_request.request_id])).rows[0].payload_json;
  expect(exceededPayload.exceeded.sort()).toEqual(["member", "output", "read_scope", "task"]);

  // If requester loses Project write access before owner approves, approval refuses and creates nothing!
  await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  as(owner);
  const refusedApproval = await accept(exceededRes.body.data.owner_request.request_id);
  expect(refusedApproval.statusCode).toBe(409);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [itemRule.id])).rows[0].n).toBe(0);
});

it("enforces viewer/outsider/private/destination boundaries, rejects disconnected/reauth/stopped/retired targets, handles grant revocation, and preserves owner card path when no offer exists", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun, session: ownerPrivateSession } = await setupAgentHost();
  const mainline = await mainlineSession();
  const limited = await limitedRoomSession([owner, peer2]); // peer is NOT in this limited Room!

  // 1. Shared rule in mainline, shared rule in limited Room, private rule in owner's private chat, and manually stopped / upgrade-retired rules.
  const sharedRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["interview"] });
  const limitedRule = await confirmSharedRule(ownerRun, limited.session, { effects: ["offer"], create_new: true });
  const ownerPrivTurn = await turnIn(ownerRun, owner, ownerPrivateSession, "private");
  const privCard = await proposeApplicationCardFor(db.pool, config, ownerPrivTurn.id, space, { effects: ["rejected"], create_new: true }, null);
  as(owner);
  const privDigestId = (await accept(privCard.modelResult.proposal_id as string)).json().data.result.digest_id as string;

  // Manually ended rule (last_error_code = NULL) and upgrade-retired-style rule (ended without gmail_reauth_required).
  const manualStoppedRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["waitlisted"], create_new: true });
  await withTransaction(db.pool, (tx) => endGmailDigestIn(tx, { spaceId: space, userId: owner }, manualStoppedRule.id));
  const upgradeRetiredRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["deadline"], create_new: true });
  await db.pool.query(`UPDATE gmail_digests SET status='ended',ended_at=now(),last_error_code=NULL WHERE id=$1`, [upgradeRetiredRule.id]);

  // Google refuses connection -> sharedRule, limitedRule, privDigestId end with gmail_reauth_required.
  await refuseConnection(connId);

  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const viewerMainline = await turnIn(ownerRun, viewer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const outsiderPriv = await turnIn(ownerRun, outsider, ownerPrivateSession, "private");

  // While still reauth_required (NOT reconnected): accurately refused with gmail_reauth_required, NO owner request!
  const whileDisconnected = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(whileDisconnected.httpStatus).toBe(409);
  expect(JSON.stringify(whileDisconnected.body)).toContain("gmail_reauth_required");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'`)).rows[0].n).toBe(0);

  // Reconnect with agent_read_enabled = false: accurately refused without requesting.
  await connect(false);
  await db.pool.query(`UPDATE gmail_connections SET agent_read_enabled=false WHERE id=$1`, [connId]);
  const readsOff = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(readsOff.httpStatus).toBe(409);
  expect(JSON.stringify(readsOff.body)).toContain("gmail_digest_connection_changed");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'`)).rows[0].n).toBe(0);

  // Turn Agent reads back on (still NO Project offer yet).
  as(owner);
  await ok(action("source.gmail.connection.set_agent_read", { connection_id: connId, enabled: true }));

  // Viewer cannot recover or request (409 schedule_not_manager, NO request created).
  const viewerTry = await callTool(viewerMainline, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(viewerTry.httpStatus).toBe(409);
  expect(JSON.stringify(viewerTry.body)).toContain("schedule_not_manager");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'`)).rows[0].n).toBe(0);

  // Outsider gets hidden not-found.
  const outsiderTry = await callTool(outsiderPriv, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(outsiderTry.httpStatus).toBe(409);
  expect(JSON.stringify(outsiderTry.body)).toContain("schedule_own_turn_required");

  // Private rule boundary: peer gets hidden not-found; owner in shared mainline also gets hidden not-found!
  const peerPrivTry = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: privDigestId, schedule: DAILY_0900 });
  expect(peerPrivTry.httpStatus).toBe(409);
  expect(JSON.stringify(peerPrivTry.body)).toContain("schedule_target_not_found");
  const ownerMainline = await turnIn(ownerRun, owner, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const ownerPrivInShared = await callTool(ownerMainline, "schedule.update", { category: "gmail_application_update", id: privDigestId, schedule: DAILY_0900 });
  expect(ownerPrivInShared.httpStatus).toBe(409);
  expect(JSON.stringify(ownerPrivInShared.body)).toContain("schedule_target_not_found");

  // Owner in their own PRIVATE conversation can draft a rebuild card for their private rule (never auto-applied without confirmation).
  const ownerPrivRebuild = await callTool(ownerPrivTurn, "schedule.update", { category: "gmail_application_update", id: privDigestId, schedule: DAILY_0900 });
  expect(ownerPrivRebuild.httpStatus, JSON.stringify(ownerPrivRebuild.body)).toBe(200);
  expect(ownerPrivRebuild.body.data.confirmation).toMatchObject({ proposal_id: expect.any(String), status: "pending" });

  // Delivery destination boundary: peer is NOT a member of `limited`, so peer cannot recover or redirect `limitedRule`!
  const wrongDest = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: limitedRule.id, schedule: DAILY_0900 });
  expect(wrongDest.httpStatus).toBe(409);
  expect(JSON.stringify(wrongDest.body)).toContain("gmail_digest_audience_outside_project");

  // Manually stopped & upgrade-retired rules MUST NEVER be revived!
  for (const forbidden of [manualStoppedRule.id, upgradeRetiredRule.id]) {
    const res = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: forbidden, schedule: DAILY_0900 });
    expect(res.httpStatus).toBe(409);
    expect(JSON.stringify(res.body)).toMatch(/schedule_target_not_found|gmail_digest_consent_ended/);
  }

  // schedule.set_status / schedule.run_now on an ended rule MUST be refused and never revive!
  expect((await callTool(peerMainline, "schedule.set_status", { category: "gmail_application_update", id: sharedRule.id, status: "active" })).httpStatus).toBe(409);
  expect((await callTool(peerMainline, "schedule.run_now", { category: "gmail_application_update", id: sharedRule.id })).httpStatus).toBe(409);

  // Owner path WITHOUT a Project offer: calling schedule.update on owner's own ended shared rule drafts owner's rebuild card (`confirmation`), preserving destination & effects!
  const ownerCardRes = await callTool(ownerMainline, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(ownerCardRes.httpStatus, JSON.stringify(ownerCardRes.body)).toBe(200);
  expect(ownerCardRes.body.data.confirmation).toMatchObject({ proposal_id: expect.any(String), status: "pending" });
  expect(JSON.stringify(ownerCardRes.body)).not.toContain("owner@gmail.example");
  as(owner);
  const ownerCardAcc = await accept(ownerCardRes.body.data.confirmation.proposal_id);
  expect(ownerCardAcc.statusCode, ownerCardAcc.body).toBe(200);
  const ownerRebuilt = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [ownerCardAcc.json().data.result.digest_id])).rows[0];
  expect(ownerRebuilt).toMatchObject({ status: "active", rebuilt_from_digest_id: sharedRule.id, notice_session_id: mainline.session, catch_up_schedule: DAILY_0900, effects: ["interview"] });

  // Revoking a Project offer AFTER collaborator recovery ends the recovered replacement at once!
  const grantableRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["under_review"], create_new: true });
  await refuseConnection(connId);
  await connect();
  as(owner);
  const offer = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future",
  }));
  const recovered = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: grantableRule.id, schedule: DAILY_0900 });
  expect(recovered.httpStatus, JSON.stringify(recovered.body)).toBe(200);
  const recoveredId = recovered.body.data.id as string;
  as(owner);
  const revoked = await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: offer.grant.grant_id }));
  expect(revoked).toMatchObject({ status: "revoked", tasks_ended: 1 });
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [recoveredId])).rows[0].status).toBe("ended");
  expect(await startGmailDigestDelivery(db.pool, config, recoveredId)).toBe("not_due");
});

it("releases grant uses when a granted Gmail rule ends (and reaps legacy ended slots on re-save), preserves Task link, paused/live slots, daily recovery, and real catch-up delivery", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();
  const taskId = randomUUID();
  await db.pool.query(`INSERT INTO tasks (id,space_id,project_id,title,status,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,'PhD Portal Watch','ready',$4,now(),now())`, [taskId, space, project, owner]);

  // Owner offers mailbox with max_tasks=1 limited to taskId.
  as(owner);
  const initialOffer = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future", task_ids: [taskId], max_tasks: 1,
  }));
  const grantId = initialOffer.grant.grant_id as string;

  // Peer creates the one granted rule via project_create; grant usage is now full (1/1).
  as(peer);
  const created = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received", "under_review"], task_id: taskId, notice_session_id: mainline.session,
  }));
  expect(created.state).toBe("created");
  const originalDigestId = created.digest_id as string;
  const listedFull = await ok(query("project.resource_grant.list", { project_id: project }));
  expect(listedFull.grants[0]).toMatchObject({ grant_id: grantId, tasks_in_use: 1, can_use: false, unavailable_reason: "max_tasks" });

  // Google refuses connection -> digest AND its grant use both end immediately, preserving board_task_id and audit event.
  await refuseConnection(connId);
  const endedUseAfterRefusal = (await db.pool.query(`SELECT status,end_reason,board_task_id FROM project_resource_grant_uses WHERE subject_id=$1`, [originalDigestId])).rows[0];
  expect(endedUseAfterRefusal).toMatchObject({ status: "ended", end_reason: "gmail_reauth_required", board_task_id: taskId });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_events WHERE grant_id=$1 AND event='task_ended' AND code='gmail_reauth_required'`, [grantId])).rows[0].n).toBeGreaterThanOrEqual(1);

  // Also simulate a legacy pre-fix row left `status='active'` on the ended digest before owner reconnects & re-saves the same offer!
  await db.pool.query(`UPDATE project_resource_grant_uses SET status='active',end_reason=NULL,ended_at=NULL WHERE subject_id=$1`, [originalDigestId]);
  as(peer);
  // Even before re-save, list usage excludes already-ended Gmail digests.
  const listedBeforeResave = await ok(query("project.resource_grant.list", { project_id: project }));
  expect(listedBeforeResave.grants[0].tasks_in_use).toBe(0);

  // Owner reconnects and re-saves the SAME offer with the SAME scope (max_tasks=1, task_ids=[taskId]) on the new generation.
  as(owner);
  await connect();
  // Also simulate a legacy pre-fix active use still present right before offer re-save (exercises applyGrantScopeToTasks -> reapEndedGmailUses).
  await db.pool.query(`UPDATE project_resource_grant_uses SET status='active',end_reason=NULL,ended_at=NULL WHERE subject_id=$1`, [originalDigestId]);
  const resaved = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: initialOffer.grant.revision,
    purposes: ["application_update"], member_scope: "future", task_ids: [taskId], max_tasks: 1,
  }));
  expect(resaved.grant).toMatchObject({ grant_id: grantId, tasks_in_use: 0 });
  // Legacy active use row was durably ended while preserving board_task_id!
  expect((await db.pool.query(`SELECT status,end_reason,board_task_id FROM project_resource_grant_uses WHERE subject_id=$1`, [originalDigestId])).rows[0])
    .toMatchObject({ status: "ended", end_reason: "gmail_reauth_required", board_task_id: taskId });
  as(peer);
  const listedReady = await ok(query("project.resource_grant.list", { project_id: project }));
  expect(listedReady.grants[0]).toMatchObject({ grant_id: grantId, tasks_in_use: 0, can_use: true, unavailable_reason: null });

  // Peer recovers the ended rule via schedule.update directly (NO owner_request!) with a daily ScheduleSpec.
  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const recovered = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: originalDigestId, schedule: DAILY_0900 });
  expect(recovered.httpStatus, JSON.stringify(recovered.body)).toBe(200);
  expect(recovered.body.data.owner_request).toBeUndefined();
  const recoveredId = recovered.body.data.id as string;
  expect(recoveredId).not.toBe(originalDigestId);
  expect((await db.pool.query(`SELECT rebuilt_from_digest_id,catch_up_schedule,notice_session_id,status FROM gmail_digests WHERE id=$1`, [recoveredId])).rows[0])
    .toMatchObject({ rebuilt_from_digest_id: originalDigestId, catch_up_schedule: DAILY_0900, notice_session_id: mainline.session, status: "active" });
  expect((await db.pool.query(`SELECT grant_id,responsible_user_id,board_task_id,status FROM project_resource_grant_uses WHERE subject_id=$1`, [recoveredId])).rows[0])
    .toMatchObject({ grant_id: grantId, responsible_user_id: peer, board_task_id: taskId, status: "active" });
  expect((await ok(query("project.resource_grant.list", { project_id: project }))).grants[0]).toMatchObject({ tasks_in_use: 1, can_use: false, unavailable_reason: "max_tasks" });

  // Real trigger verification with mocked external Google Gmail API: daily catch-up finds missed mail and starts a delivery Run under the grant!
  const msgTime = Date.now() - 30_000;
  google.messages = [{ id: "deadbeef01", threadId: "deadbeef01", internalDate: String(msgTime), labelIds: ["INBOX"] }];
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '2 hours',catch_up_checked_until=now()-interval '2 hours',catch_up_next_at=now()-interval '1 minute' WHERE id=$1`, [recoveredId]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  for (let round = 0; round < 6; round += 1) {
    const cu = (await db.pool.query<{ catch_up_started_at: string | null }>(`SELECT catch_up_started_at FROM gmail_digests WHERE id=$1`, [recoveredId])).rows[0];
    if (cu.catch_up_started_at === null) break;
    await db.pool.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=NULL WHERE gmail_connection_id=$1`, [connId]);
    expect(await syncGmailMailbox(config, db.pool, connId)).toMatchObject({ status: "synced" });
  }
  expect((await db.pool.query(`SELECT catch_up_started_at,mail_recovery_after FROM gmail_digests WHERE id=$1`, [recoveredId])).rows[0])
    .toEqual({ catch_up_started_at: null, mail_recovery_after: null });
  expect((await db.pool.query(`SELECT google_message_id FROM gmail_digest_mail_items WHERE digest_id=$1`, [recoveredId])).rows).toEqual([{ google_message_id: "deadbeef01" }]);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=now()-interval '1 second' WHERE id=$1`, [recoveredId]);
  expect(await startGmailDigestDelivery(db.pool, config, recoveredId)).toBe("started");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_admitted'`, [grantId])).rows[0].n).toBe(1);

  // A paused task MUST NOT be released on offer re-save, and still occupies its max_tasks=1 slot!
  const paused = await callTool(peerMainline, "schedule.set_status", { category: "gmail_application_update", id: recoveredId, status: "paused" });
  expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(200);
  as(owner);
  const resavedWhilePaused = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: resaved.grant.revision,
    purposes: ["application_update"], member_scope: "future", task_ids: [taskId], max_tasks: 1,
  }));
  expect(resavedWhilePaused.grant.tasks_in_use).toBe(1);
  expect((await db.pool.query(`SELECT status FROM project_resource_grant_uses WHERE subject_id=$1`, [recoveredId])).rows[0].status).toBe("active");
  as(peer2);
  const blockedByPaused = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received"], task_id: taskId, notice_session_id: mainline.session,
  }));
  expect(blockedByPaused).toMatchObject({ state: "requested", exceeded: ["max_tasks"] });

  // Raising max_tasks=2 lets peer2 create a second live task; re-saving again keeps BOTH paused and active tasks active!
  as(owner);
  const raised = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: resavedWhilePaused.grant.revision,
    purposes: ["application_update"], member_scope: "future", task_ids: [taskId], max_tasks: 2,
  }));
  as(peer2);
  const second = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["interview"], task_id: taskId, notice_session_id: mainline.session,
  }));
  expect(second.state).toBe("created");
  as(owner);
  const resavedTwo = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: raised.grant.revision,
    purposes: ["application_update"], member_scope: "future", task_ids: [taskId], max_tasks: 2,
  }));
  expect(resavedTwo.grant.tasks_in_use).toBe(2);
  expect((await db.pool.query(`SELECT status FROM project_resource_grant_uses WHERE subject_id=ANY($1::varchar[]) ORDER BY created_at`, [[recoveredId, second.digest_id]])).rows)
    .toEqual([{ status: "active" }, { status: "active" }]);
});

it("scopes recovery request deduplication by resource_generation (including no-offer requests), refuses stale-generation cards, and completes approval on the current generation", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();
  const oldRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["submission_received", "offer"] });

  // Google refuses and owner reconnects (gen N) WITHOUT creating any Project offer.
  await refuseConnection(connId);
  await connect();
  const genAfterFirstReconnect = (await db.pool.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [connId])).rows[0].generation;

  // Peer calls schedule.update with NO offer -> creates private owner_request (no_grant) bound to gen N; same-gen retry deduplicates.
  const peerTurn1 = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const req1 = await callTool(peerTurn1, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(req1.httpStatus, JSON.stringify(req1.body)).toBe(200);
  const reqIdGen1 = req1.body.data.owner_request.request_id as string;
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [reqIdGen1])).rows[0].payload_json)
    .toMatchObject({ resource_generation: genAfterFirstReconnect, grant_id: null, exceeded: ["no_grant"] });

  const peerTurn2 = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const req1Repeat = await callTool(peerTurn2, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(req1Repeat.httpStatus).toBe(200);
  expect(req1Repeat.body.data.owner_request.request_id).toBe(reqIdGen1);

  const stateOfFirst = async () => {
    const listed = await callTool(peerTurn2, "project.resource_grant.list", {});
    expect(listed.httpStatus, JSON.stringify(listed.body)).toBe(200);
    return listed.body.data.requests.find((request: any) => request.request_id === reqIdGen1).status;
  };
  expect(await stateOfFirst()).toBe("pending");

  // While reqIdGen1 is still pending, owner reconnects Gmail again -> generation increments!
  as(owner);
  await connect();
  const genAfterSecondReconnect = (await db.pool.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [connId])).rows[0].generation;
  expect(genAfterSecondReconnect).toBeGreaterThan(genAfterFirstReconnect);

  expect(await stateOfFirst()).toBe("expired");
  // Old pending card from gen N CANNOT be applied (409 resource_changed).
  as(owner);
  const staleAccept = await accept(reqIdGen1);
  expect(staleAccept.statusCode).toBe(409);
  expect(staleAccept.body).toContain("resource_changed");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1`, [oldRule.id])).rows[0].n).toBe(0);

  // Peer retries the SAME schedule on gen N+1 -> MUST get a fresh request card bound to gen N+1 (NOT reqIdGen1)!
  const peerTurn3 = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const req2 = await callTool(peerTurn3, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(req2.httpStatus, JSON.stringify(req2.body)).toBe(200);
  const reqIdGen2 = req2.body.data.owner_request.request_id as string;
  expect(reqIdGen2).not.toBe(reqIdGen1);
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [reqIdGen2])).rows[0].payload_json)
    .toMatchObject({ resource_generation: genAfterSecondReconnect, grant_id: null, exceeded: ["no_grant"] });

  // Retrying again on gen N+1 deduplicates to reqIdGen2!
  const peerTurn4 = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const req2Repeat = await callTool(peerTurn4, "schedule.update", { category: "gmail_application_update", id: oldRule.id, schedule: DAILY_0900 });
  expect(req2Repeat.httpStatus).toBe(200);
  expect(req2Repeat.body.data.owner_request.request_id).toBe(reqIdGen2);

  // Owner approves reqIdGen2 -> succeeds and creates the replacement automation without creating/widening any offer!
  as(owner);
  const accepted = await accept(reqIdGen2);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const createdId = accepted.json().data.result.digest_id as string;
  expect((await db.pool.query(`SELECT status,rebuilt_from_digest_id,catch_up_schedule,notice_session_id FROM gmail_digests WHERE id=$1`, [createdId])).rows[0])
    .toMatchObject({ status: "active", rebuilt_from_digest_id: oldRule.id, catch_up_schedule: DAILY_0900, notice_session_id: mainline.session });
  expect((await db.pool.query(`SELECT grant_id,responsible_user_id,request_proposal_id FROM project_resource_grant_uses WHERE subject_id=$1`, [createdId])).rows[0])
    .toMatchObject({ grant_id: null, responsible_user_id: peer, request_proposal_id: reqIdGen2 });
});

it("rejects rebuilds_digest_id on public source.gmail.application_updates.project_create while preserving independent creation, and keeps historical outputs=null item_progress live tasks on grant re-save", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun } = await setupAgentHost();
  const mainline = await mainlineSession();
  const endedRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["submission_received"] });
  await refuseConnection(connId);
  await connect();

  // Owner offers mailbox with outputs=null (standard outputs default for new/recovered tasks).
  as(owner);
  const offer = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future", outputs: null,
  }));
  const grantId = offer.grant.grant_id as string;

  // Public source.gmail.application_updates.project_create MUST reject rebuilds_digest_id (both HTTP and Agent tool) without silently creating anything!
  as(peer);
  const rejectedHttp = await action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, rebuilds_digest_id: endedRule.id, notice_session_id: mainline.session,
  });
  expect(rejectedHttp.statusCode).toBeGreaterThanOrEqual(400);
  expect(rejectedHttp.statusCode).toBeLessThan(500);
  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", [owner, peer, peer2, viewer]);
  const rejectedTool = await callTool(peerMainline, "source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, rebuilds_digest_id: endedRule.id,
  });
  expect(rejectedTool.httpStatus).toBeGreaterThanOrEqual(400);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE status='active'`)).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'`)).rows[0].n).toBe(0);

  // Normal independent project_create (without rebuilds_digest_id) works unchanged and creates an independent rule (rebuilt_from_digest_id=null).
  as(peer);
  const independent = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received"], notice_session_id: mainline.session,
  }));
  expect(independent.state).toBe("created");
  const liveId = independent.digest_id as string;
  expect((await db.pool.query(`SELECT status,rebuilt_from_digest_id FROM gmail_digests WHERE id=$1`, [liveId])).rows[0])
    .toMatchObject({ status: "active", rebuilt_from_digest_id: null });

  // Finding 4: simulate a historical live task under an outputs=null grant that already carries item_progress.
  await db.pool.query(`UPDATE gmail_digests SET effects=$2::jsonb WHERE id=$1`, [liveId, JSON.stringify(["submission_received", "item_progress"])]);
  await db.pool.query(`UPDATE project_resource_grant_uses SET outputs=$2::varchar[] WHERE subject_id=$1`, [liveId, ["submission_received", "item_progress"]]);

  // Re-saving the same grant (still outputs=null) MUST NOT terminate that historical live task!
  as(owner);
  const resavedSame = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: offer.grant.revision,
    purposes: ["application_update"], member_scope: "future", outputs: null, max_tasks: 5,
  }));
  expect(resavedSame.grant.tasks_in_use).toBe(1);
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [liveId])).rows[0].status).toBe("active");
  expect((await db.pool.query(`SELECT status FROM project_resource_grant_uses WHERE subject_id=$1`, [liveId])).rows[0].status).toBe("active");

  // Meanwhile, a NEW project_create requesting item_progress under outputs=null is NOT auto-granted — it requests owner approval (`exceeded: ['output']`).
  as(peer2);
  const newItemProgress = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received", "item_progress"], notice_session_id: mainline.session,
  }));
  expect(newItemProgress).toMatchObject({ state: "requested", exceeded: ["output"] });

  // Explicitly narrowing outputs to ['submission_received'] (non-null, excluding item_progress) still ends the task as expected.
  as(owner);
  await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: resavedSame.grant.revision,
    purposes: ["application_update"], member_scope: "future", outputs: ["submission_received"], max_tasks: 5,
  }));
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [liveId])).rows[0].status).toBe("ended");
  expect((await db.pool.query(`SELECT status,end_reason FROM project_resource_grant_uses WHERE subject_id=$1`, [liveId])).rows[0])
    .toMatchObject({ status: "ended", end_reason: "grant_scope_narrowed" });
});

it("requires explicit combined owner consent once, then lets current writers set up multiple shared rules and stops them on offer revocation", async () => {
  if (!db.available) return;
  const connection = await connect();
  const { run } = await setupAgentHost();
  const { session } = await mainlineSession();
  const draft = async (both: boolean) => {
    const result = await proposeGmailDelegation(db.pool, run, space, { project_wide: true, include_application_updates: both }, randomUUID());
    expect(result.modelResult).toMatchObject({ ok: true, proposal_id: expect.any(String) });
    return result.modelResult.proposal_id as string;
  };
  const read = await draft(false);
  await ok(accept(read));
  const offers = async () => (await db.pool.query("SELECT * FROM project_resource_grants WHERE resource_id=$1", [connection])).rows;
  expect(await offers()).toHaveLength(0);
  const both = await draft(true);
  const card = (await db.pool.query("SELECT summary,visibility FROM proposals WHERE id=$1", [both])).rows[0];
  expect(card).toMatchObject({ visibility: "private", summary: expect.stringContaining("automatic application updates") });
  as(peer);
  expect((await accept(both)).statusCode).toBe(404);
  expect(await offers()).toHaveLength(0);
  as(owner);
  await ok(accept(both));
  const [grant] = await offers();
  expect(grant).toMatchObject({ member_scope: "current", purposes: ["application_update"], proposal_id: both });
  expect(grant.member_user_ids).toEqual(expect.arrayContaining([peer, peer2]));
  expect(grant.member_user_ids).not.toContain(viewer);
  const ids: string[] = [];
  for (const user of [peer, peer2]) {
    as(user);
    const rule = await ok(action("source.gmail.application_updates.project_create", {
      project_id: project, effects: ["offer"], notice_session_id: session, fallback_check: { mode: "schedule", schedule: DAILY_0900 },
    }));
    expect(rule.state).toBe("created");
    ids.push(rule.digest_id);
  }
  expect((await db.pool.query("SELECT id FROM proposals WHERE proposal_type='project_resource_request'")).rows).toHaveLength(0);
  as(owner);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: grant.id }));
  expect((await db.pool.query("SELECT status FROM gmail_digests WHERE id=ANY($1::varchar[])", [ids])).rows).toEqual([{ status: "ended" }, { status: "ended" }]);
  expect((await db.pool.query("SELECT id FROM gmail_read_delegations WHERE status='active' AND gmail_connection_id=$1", [connection])).rows).toHaveLength(1);
});

it("a pending combined card cannot replace a narrower offer or commit only its read permission", async () => {
  if (!db.available) return;
  const connection = await connect();
  const { run } = await setupAgentHost();
  const draft = await proposeGmailDelegation(db.pool, run, space, { project_wide: true, include_application_updates: true }, randomUUID());
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connection,
    purposes: ["application_update"], member_scope: "selected", member_user_ids: [peer], max_tasks: 1 }));
  expect((await accept(draft.modelResult.proposal_id as string)).statusCode).toBe(409);
  expect((await db.pool.query("SELECT max_tasks,member_user_ids FROM project_resource_grants WHERE resource_id=$1", [connection])).rows).toEqual([{ max_tasks: 1, member_user_ids: [peer] }]);
  expect((await db.pool.query("SELECT id FROM gmail_read_delegations WHERE gmail_connection_id=$1", [connection])).rows).toHaveLength(0);
});

it("turning Agent reads back on does not restore the previous Project automation offer", async () => {
  if (!db.available) return;
  const connection = await connect();
  await setupAgentHost();
  const { session } = await mainlineSession();
  const { grant } = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox",
    resource_id: connection, purposes: ["application_update"], member_scope: "current" }));
  as(peer);
  const create = () => action("source.gmail.application_updates.project_create", { project_id: project, effects: ["offer"], notice_session_id: session });
  const rule = await ok(create());
  as(owner);
  for (const enabled of [false, true]) await ok(action("source.gmail.connection.set_agent_read", { connection_id: connection, enabled }));
  expect((await db.pool.query("SELECT status FROM project_resource_grants WHERE id=$1", [grant.grant_id])).rows[0]).toEqual({ status: "revoked" });
  expect((await db.pool.query("SELECT status FROM gmail_digests WHERE id=$1", [rule.digest_id])).rows[0]).toEqual({ status: "ended" });
  as(peer);
  const blocked = await create();
  expect(blocked.statusCode).toBe(409);
  expect(blocked.body).toContain("project_resource_no_grant");
});

it("routes Project monitoring to the shared mailbox and preserves explicit personal reminders", async () => {
  if (!db.available) return;
  const connection = await connect();
  const { run } = await setupAgentHost();
  const { session } = await mainlineSession();
  const share = await proposeGmailDelegation(db.pool, run, space, { project_wide: true }, randomUUID());
  await ok(accept(share.modelResult.proposal_id as string));
  const turn = await turnIn(run, peer, session, "selected_users", [owner, peer, peer2, viewer]);
  const list = "project.resource_grant.list", create = "source.gmail.application_updates.project_create";
  const monitor = "source.gmail.monitor.propose";
  const args = { purpose: "新邮件监控和每天定时检查，补录最近几天的邮件", label_any: ["INBOX"] };
  const catalog = await new CliAgentToolTransport(config).list(turn);
  const required = (name: string) => (catalog.find(tool => tool.name === name)!.input_schema as { required: string[] }).required;
  expect(required(list)).not.toContain("project_id");
  expect(required(create)).toContain("project_id");
  const bad = await callTool(turn, list, { invalid: "hidden" });
  expect(bad.httpStatus).toBe(422);
  expect(bad.body.error.message).toContain("retry project.resource_grant.list once with {}");
  expect(JSON.stringify(bad.body)).not.toContain("hidden");
  expect((await callTool(turn, list, { project_id: randomUUID() })).httpStatus).toBe(404);
  const listed = await callTool(turn, list, {});
  expect(listed.httpStatus, JSON.stringify(listed.body)).toBe(200);
  expect(listed.body.data).toMatchObject({ grants: [], requests: [], project_gmail: {
    project_id: project, delegated_read: true, shared_updates: false, has_offer: false, next_step: expect.stringContaining("Shared resources"),
  } });
  const redirected = await callTool(turn, monitor, args);
  expect(redirected).toMatchObject({ ok: true, status: "project_context", personal_card_created: false, next_step: expect.stringContaining(list) });
  expect(JSON.stringify([listed.body, redirected])).not.toContain("owner@gmail.example");
  expect(JSON.stringify([listed.body, redirected])).not.toContain(connection);
  expect((await callTool(turn, create, { project_id: project, effects: ["offer"] })).httpStatus).toBe(409);
  expect((await db.pool.query("SELECT id FROM proposals WHERE proposal_type IN ('gmail_monitor_create','project_resource_request')")).rows).toHaveLength(0);
  // An explicit private reminder still uses the person's own chooser, never the delegated mailbox.
  const personal = await callTool(turn, monitor, { ...args, personal_reminder: true, purpose: "Remind only me about my own mail" });
  expect(personal).toMatchObject({ ok: true, status: "pending" });
  expect((await db.pool.query("SELECT owner_user_id,payload_json FROM proposals WHERE id=$1", [personal.proposal_id])).rows[0])
    .toMatchObject({ owner_user_id: peer, payload_json: { mailbox_choices: [], connection_id: null } });
  expect((await callTool(turn, monitor, args)).status).toBe("project_context");
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox",
    resource_id: connection, purposes: ["application_update"], member_scope: "current" }));
  const ready = await callTool(turn, list, {});
  expect(ready.body.data.project_gmail).toMatchObject({ has_offer: true, next_step: expect.stringContaining(create) });
  const created = await callTool(turn, create, { project_id: ready.body.data.project_gmail.project_id, effects: ["offer"], fallback_check: { mode: "schedule", schedule: DAILY_0900 } });
  expect(created.body.data, JSON.stringify(created.body)).toMatchObject({ state: "created", project_id: project });
  expect((await callTool(turn, list, {})).body.data.project_gmail.shared_updates).toBe(true);
  expect((await db.pool.query(`SELECT ${gmailSyncWantedSql("$1")} AS wanted, ${gmailSyncPollWantedSql("$1")} AS poll`, [connection])).rows[0])
    .toEqual({ wanted: true, poll: false });
  expect((await db.pool.query("SELECT id FROM gmail_monitor_rules")).rows).toHaveLength(0);
});
