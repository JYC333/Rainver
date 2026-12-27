import { proposeGmailDelegation } from "../src/modules/sources/gmail/gmailDelegations.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { GmailApplicationUpdatesProposeInput, RainverPlugin } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { watchSavepoints } from "./support/savepointWatch.js";
import { seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { type ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { withTransaction } from "../src/db/tx.js";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";
import { createPluginHost } from "../src/composition/pluginHost.js";
import { migrateOperationPlugin } from "../src/modules/plugins/operationMigrations.js";
import { pluginServiceFor } from "../src/modules/plugins/service.js";
import { __setGmailOAuthGuardForTests } from "../src/modules/sources/gmail/gmailOAuthTransport.js";
import { __setGmailProfileGuardForTests } from "../src/modules/sources/gmail/gmailOAuthFlow.js";
import { __setGmailSyncGuardForTests } from "../src/modules/sources/gmail/gmailMailboxSync.js";
import { __setGmailWatchGuardForTests } from "../src/modules/sources/gmail/gmailWatch.js";
import { __setGmailReadGuardForTests } from "../src/modules/sources/gmail/gmailMailReads.js";
import { changeGmailMailboxStatus } from "../src/modules/sources/gmail/gmailConnections.js";
import { gmailSyncPollWantedSql, gmailSyncWantedSql } from "../src/modules/sources/gmail/gmailSyncRequests.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";
import { endGmailDigestIn } from "../src/modules/sources/gmail/gmailDigests.js";
import { startDueApplicationCatchUps } from "../src/modules/sources/gmail/gmailApplicationCatchUpWorker.js";
import { proposeApplicationCardFor } from "./support/gmailTaskTarget.js";
import { proposalRevisionSql } from "../src/modules/proposals/proposalRevision.js";

/**
 * Real-PostgreSQL regressions for Gmail application updates after a lost authorization, shared results conversations
 * and Project offers (ADR 0039 §2–3, ADR 0040: an ended rule stays its owner's; Project rules are the Project's). Only Google OAuth/Gmail endpoints are stubbed at `globalThis.fetch`;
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
  createPluginHost([plugin]).activate(app, config);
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

it("keeps an authorization-lost ended rule its owner's: other members (editors, viewers, outsiders) are refused without any request, a private rule stays hidden in shared conversations, stopped rules never revive, and the owner's own card sets it up again in its original destination", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun, session: ownerPrivateSession } = await setupAgentHost();
  const mainline = await mainlineSession();

  // A rule posting to the mainline, a private rule, and one its owner stopped by hand.
  const sharedRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["interview"] });
  const ownerPrivTurn = await turnIn(ownerRun, owner, ownerPrivateSession, "private");
  const privCard = await proposeApplicationCardFor(db.pool, config, ownerPrivTurn.id, space, { effects: ["rejected"], create_new: true }, null);
  as(owner);
  const privDigestId = (await accept(privCard.modelResult.proposal_id as string)).json().data.result.digest_id as string;
  const manualStoppedRule = await confirmSharedRule(ownerRun, mainline.session, { effects: ["waitlisted"], create_new: true });
  await withTransaction(db.pool, (tx) => endGmailDigestIn(tx, { spaceId: space, userId: owner }, manualStoppedRule.id));

  // Google refuses the connection: the live rules end with gmail_reauth_required; the owner reconnects.
  await refuseConnection(connId);
  await connect();
  // Even with an offer to the Project, the ended rule stays its owner's (ADR 0040 §1): an offer is no recovery basis.
  as(owner);
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, purposes: ["application_update"], member_scope: "future" }));

  const readers = [owner, peer, peer2, viewer];
  const peerMainline = await turnIn(ownerRun, peer, mainline.session, "selected_users", readers);
  const viewerMainline = await turnIn(ownerRun, viewer, mainline.session, "selected_users", readers);
  const outsiderPriv = await turnIn(ownerRun, outsider, ownerPrivateSession, "private");
  for (const turn of [peerMainline, viewerMainline]) {
    const refused = await callTool(turn, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
    expect(refused.httpStatus).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("schedule_not_manager");
  }
  // A rule its owner stopped by hand is not in the Project's ended list, so another member's id finds nothing.
  const stoppedByOwner = await callTool(peerMainline, "schedule.update", { category: "gmail_application_update", id: manualStoppedRule.id, schedule: DAILY_0900 });
  expect(stoppedByOwner.httpStatus).toBe(409);
  expect(JSON.stringify(stoppedByOwner.body)).toContain("schedule_target_not_found");
  expect(JSON.stringify(stoppedByOwner.body)).not.toContain("schedule_not_manager");
  const outsiderTry = await callTool(outsiderPriv, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(outsiderTry.httpStatus).toBe(409);
  expect(JSON.stringify(outsiderTry.body)).toContain("schedule_own_turn_required");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_resource_request'`)).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE rebuilt_from_digest_id=$1 OR ownership='project'`, [sharedRule.id])).rows[0].n).toBe(0);

  // A private rule is never exposed in a shared conversation, to another member or to its owner.
  const ownerMainline = await turnIn(ownerRun, owner, mainline.session, "selected_users", readers);
  for (const turn of [peerMainline, ownerMainline]) {
    const hidden = await callTool(turn, "schedule.update", { category: "gmail_application_update", id: privDigestId, schedule: DAILY_0900 });
    expect(hidden.httpStatus).toBe(409);
    expect(JSON.stringify(hidden.body)).toContain("schedule_target_not_found");
  }
  // In their own private conversation the owner drafts a card for it (nothing applied before they accept).
  const ownerPrivRebuild = await callTool(ownerPrivTurn, "schedule.update", { category: "gmail_application_update", id: privDigestId, schedule: DAILY_0900 });
  expect(ownerPrivRebuild.httpStatus, JSON.stringify(ownerPrivRebuild.body)).toBe(200);
  expect(ownerPrivRebuild.body.data.confirmation).toMatchObject({ proposal_id: expect.any(String), status: "pending" });

  // A rule stopped by hand never revives, and an ended rule is never paused, resumed or run.
  const stopped = await callTool(ownerMainline, "schedule.update", { category: "gmail_application_update", id: manualStoppedRule.id, schedule: DAILY_0900 });
  expect(stopped.httpStatus).toBe(409);
  expect(JSON.stringify(stopped.body)).toContain("gmail_digest_consent_ended");
  expect((await callTool(ownerMainline, "schedule.set_status", { category: "gmail_application_update", id: sharedRule.id, status: "active" })).httpStatus).toBe(409);
  expect((await callTool(ownerMainline, "schedule.run_now", { category: "gmail_application_update", id: sharedRule.id })).httpStatus).toBe(409);

  // The owner's own card sets it up again as their rule, in the same destination and with the same effects.
  const ownerCardRes = await callTool(ownerMainline, "schedule.update", { category: "gmail_application_update", id: sharedRule.id, schedule: DAILY_0900 });
  expect(ownerCardRes.httpStatus, JSON.stringify(ownerCardRes.body)).toBe(200);
  expect(ownerCardRes.body.data.confirmation).toMatchObject({ proposal_id: expect.any(String), status: "pending" });
  expect(JSON.stringify(ownerCardRes.body)).not.toContain("owner@gmail.example");
  as(owner);
  const ownerCardAcc = await accept(ownerCardRes.body.data.confirmation.proposal_id);
  expect(ownerCardAcc.statusCode, ownerCardAcc.body).toBe(200);
  const ownerRebuilt = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [ownerCardAcc.json().data.result.digest_id])).rows[0];
  expect(ownerRebuilt).toMatchObject({ status: "active", ownership: "personal", rebuilt_from_digest_id: sharedRule.id, notice_session_id: mainline.session, catch_up_schedule: DAILY_0900, effects: ["interview"] });
});

it("creates an independent Project rule, and stops one recording item_progress once its offer's outputs are the effective standard ones (null)", async () => {
  if (!db.available) return;
  const connId = await connect();
  await setupAgentHost();
  const mainline = await mainlineSession();
  // Owner offers mailbox with outputs=null (the standard outputs for its rules).
  as(owner);
  const offer = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId,
    purposes: ["application_update"], member_scope: "future", outputs: null,
  }));
  const grantId = offer.grant.grant_id as string;

  // A rule is never set up as a rebuild of another: the public command and the Agent tool refuse a client's
  // rebuilds_digest_id (not part of their input) and create nothing.
  const digests = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE space_id=$1`, [space])).rows[0].n;
  const rulesBefore = await digests();
  as(peer);
  const rebuildHttp = await action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received"], rebuilds_digest_id: randomUUID() });
  expect(rebuildHttp.statusCode).toBeGreaterThanOrEqual(400);
  expect(rebuildHttp.statusCode).toBeLessThan(500);
  const { run: hostRun } = { run: (await db.pool.query(`SELECT id FROM runs WHERE space_id=$1 AND owner_user_id=$2 ORDER BY created_at LIMIT 1`, [space, owner])).rows[0].id as string };
  const rebuildTool = await callTool(await turnIn(hostRun, peer, mainline.session, "selected_users", [owner, peer]), "source.gmail.application_updates.project_create",
    { project_id: project, grant_id: grantId, effects: ["submission_received"], rebuilds_digest_id: randomUUID() });
  expect(rebuildTool.httpStatus).toBeGreaterThanOrEqual(400);
  expect(rebuildTool.httpStatus).toBeLessThan(500);
  expect(await digests()).toBe(rulesBefore);

  // project_create sets up an independent rule (rebuilt_from_digest_id=null).
  as(peer);
  const independent = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received"], notice_session_id: mainline.session,
  }));
  expect(independent.state).toBe("created");
  const liveId = independent.digest_id as string;
  expect((await db.pool.query(`SELECT status,rebuilt_from_digest_id FROM gmail_digests WHERE id=$1`, [liveId])).rows[0])
    .toMatchObject({ status: "active", rebuilt_from_digest_id: null });

  // A live rule under an outputs=null offer that carries item_progress (as an approved exception would).
  await db.pool.query(`UPDATE gmail_digests SET effects=$2::jsonb WHERE id=$1`, [liveId, JSON.stringify(["submission_received", "item_progress"])]);
  await db.pool.query(`UPDATE project_resource_grant_uses SET outputs=$2::varchar[] WHERE subject_id=$1`, [liveId, ["submission_received", "item_progress"]]);

  // Outputs left unnamed mean the effective standard outputs, which never include item_progress (ADR 0034 §5a, ADR 0040
  // §5): re-saving the offer with outputs=null stops that historical rule — paused and kept, its use ended — and a run
  // of it is refused in the meantime, before the save reaches it.
  const { admitGrantedApplicationRun } = await import("../src/modules/sources/gmail/gmailGrantedApplicationUpdates.js");
  const before = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [liveId])).rows[0];
  expect(await withTransaction(db.pool, (tx) => admitGrantedApplicationRun(tx, before))).toEqual({ state: "ended" });
  expect((await db.pool.query(`SELECT status,waiting_on FROM gmail_digests WHERE id=$1`, [liveId])).rows[0]).toEqual({ status: "paused", waiting_on: "gmail_resource_authorization_ended" });
  as(owner);
  const resavedSame = await ok(action("project.resource_grant.save", {
    project_id: project, resource_kind: "gmail_mailbox", resource_id: connId, grant_id: grantId, expected_revision: offer.grant.revision,
    purposes: ["application_update"], member_scope: "future", outputs: null, max_tasks: 5,
  }));
  expect(resavedSame.grant.tasks_in_use).toBe(0);
  expect((await db.pool.query(`SELECT status,waiting_on FROM gmail_digests WHERE id=$1`, [liveId])).rows[0]).toEqual({ status: "paused", waiting_on: "gmail_resource_authorization_ended" });
  expect((await db.pool.query(`SELECT status FROM project_resource_grant_uses WHERE subject_id=$1 ORDER BY created_at DESC LIMIT 1`, [liveId])).rows[0].status).toBe("ended");
  // An editor's resume under the same offer is refused: it still records more than the offer allows.
  as(peer);
  const resume = await action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: liveId, status: "active" });
  expect(resume.statusCode).toBe(409);
  expect(resume.json().error.metadata.code).toBe("gmail_resource_authorization_ended");

  // Meanwhile, a NEW project_create requesting item_progress under outputs=null is NOT auto-granted — it requests owner approval (`exceeded: ['output']`).
  as(peer2);
  const newItemProgress = await ok(action("source.gmail.application_updates.project_create", {
    project_id: project, grant_id: grantId, effects: ["submission_received", "item_progress"], notice_session_id: mainline.session,
  }));
  expect(newItemProgress).toMatchObject({ state: "requested", exceeded: ["output"] });

  // Who may act is decided before what is asked: a read-only member's malformed schedule is refused as not theirs to
  // manage, not as invalid input, and nothing changes.
  const readers = [owner, peer, peer2, viewer];
  const badSchedule = { ...DAILY_0900, timezone: "Mars/Olympus_Mons" };
  const viewerTurn = await turnIn(hostRun, viewer, mainline.session, "selected_users", readers);
  const viewerBad = await callTool(viewerTurn, "schedule.update", { category: "gmail_application_update", id: liveId, schedule: badSchedule });
  expect(viewerBad.httpStatus, JSON.stringify(viewerBad.body)).toBe(409);
  expect(JSON.stringify(viewerBad.body)).toContain("schedule_not_manager");
  // A stopped Project rule stays listed to the Project and stops for everyone alike: a visible refusal, never a hidden
  // one, before its input is looked at, and its owner cannot rebuild it either.
  as(peer);
  await ok(action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: liveId, status: "stopped" }));
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [liveId])).rows[0])
    .toEqual({ status: "ended", last_error_code: "gmail_project_rule_stopped" });
  for (const [who, schedule] of [[peer, DAILY_0900], [peer2, badSchedule], [viewer, badSchedule], [owner, DAILY_0900]] as const) {
    const stopped = await callTool(await turnIn(hostRun, who, mainline.session, "selected_users", readers), "schedule.update",
      { category: "gmail_application_update", id: liveId, schedule });
    expect(stopped.httpStatus, JSON.stringify(stopped.body)).toBe(409);
    expect(JSON.stringify(stopped.body)).toContain("schedule_not_permitted");
    expect(JSON.stringify(stopped.body)).toContain("stopped for good");
  }
  expect(await digests()).toBe(rulesBefore + 1);
});

it("an offer and a request hold for the mailbox generation they were made on: the same scope is already offered only on it, and a request made before a reconnect is history, never a pending approval", async () => {
  if (!db.available) return;
  const connId = await connect();
  const { run: ownerRun, session: ownerSession } = await setupAgentHost();
  const generation = async () => (await db.pool.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [connId])).rows[0]!.generation;
  const scope = { resource_kind: "gmail_mailbox", purposes: ["application_update"], member_scope: "future", outputs: ["deadline"] };
  const ownerTurn = () => turnIn(ownerRun, owner, ownerSession, "private");
  const drafted = await callTool(await ownerTurn(), "project.resource_grant.propose", scope);
  expect(drafted.httpStatus, JSON.stringify(drafted.body)).toBe(200);
  as(owner);
  expect((await accept(drafted.body.data.proposal_id)).statusCode).toBe(200);
  const again = await callTool(await ownerTurn(), "project.resource_grant.propose", scope);
  expect(again.body.data).toMatchObject({ state: "already_granted", proposal_id: null });

  // An editor asks beyond the offer: a private request on this generation, waiting for the owner.
  const asked = generation();
  as(peer);
  const request = await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"] }));
  expect(request).toMatchObject({ state: "requested", exceeded: ["output"] });
  const { listResourceRequests } = await import("../src/modules/projectResources/requests.js");
  const statusOf = async (viewer: string, id: string) => (await listResourceRequests(db.pool, space, project, viewer)).find((r) => r.request_id === id)?.status;
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [request.request_id])).rows[0].payload_json)
    .toMatchObject({ resource_generation: await asked });
  expect([await statusOf(owner, request.request_id), await statusOf(peer, request.request_id)]).toEqual(["pending", "pending"]);

  // Google refuses the mailbox and the owner reconnects it: a new generation.
  await refuseConnection(connId);
  as(owner);
  await connect();
  expect(await generation()).toBeGreaterThan(await asked);
  // The earlier request cannot run on it: listed as history to both, and its approval applies nothing.
  expect([await statusOf(owner, request.request_id), await statusOf(peer, request.request_id)]).toEqual(["expired", "expired"]);
  const rules = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE space_id=$1`, [space])).rows[0].n;
  const rulesBefore = await rules();
  as(owner);
  expect((await accept(request.request_id)).statusCode).toBeGreaterThanOrEqual(400);
  expect(await rules()).toBe(rulesBefore);
  // The same scope is no longer "already offered": the owner confirms it again for the reconnected mailbox.
  const renewed = await callTool(await ownerTurn(), "project.resource_grant.propose", scope);
  expect(renewed.httpStatus, JSON.stringify(renewed.body)).toBe(200);
  expect(renewed.body.data).toMatchObject({ state: "pending" });
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [renewed.body.data.proposal_id])).rows[0].payload_json)
    .toMatchObject({ resource_generation: await generation() });
});

it("a request is asked again as the same request only while it waits with exactly what it froze; a changed offer, operation or a Gmail row without its offer's revision gets a fresh one", async () => {
  if (!db.available) return;
  await connect();
  const { run: ownerRun, session: ownerSession } = await setupAgentHost();
  const scope = { resource_kind: "gmail_mailbox", purposes: ["application_update"], member_scope: "future", outputs: ["deadline"] };
  const drafted = await callTool(await turnIn(ownerRun, owner, ownerSession, "private"), "project.resource_grant.propose", scope);
  expect(drafted.httpStatus, JSON.stringify(drafted.body)).toBe(200);
  as(owner);
  expect((await accept(drafted.body.data.proposal_id)).statusCode).toBe(200);
  as(peer);
  const asked = await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"] }));
  expect(asked).toMatchObject({ state: "requested", exceeded: ["output"] });
  const row = (await db.pool.query<{ payload_json: Record<string, unknown>; action_idempotency_key: string }>(
    `SELECT payload_json,action_idempotency_key FROM proposals WHERE id=$1`, [asked.request_id])).rows[0]!;
  expect(row.payload_json).toMatchObject({ grant_revision: expect.any(Number) });
  const { createResourceRequest } = await import("../src/modules/projectResources/requests.js");
  const ask = (payload: Record<string, unknown>) => createResourceRequest(db.pool, {
    spaceId: space, ownerUserId: owner, createdByRunId: null, createdByAgentId: null, key: row.action_idempotency_key,
    payload: payload as Parameters<typeof createResourceRequest>[1]["payload"] });
  const requests = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE space_id=$1 AND proposal_type='project_resource_request'`, [space])).rows[0].n;

  // A retry of exactly the same ask is that request, however often it comes.
  expect(await ask(row.payload_json)).toBe(asked.request_id);
  expect(await ask(row.payload_json)).toBe(asked.request_id);
  expect(await requests()).toBe(1);
  // The offer changed at the same mailbox generation: the waiting request cannot be approved on it, so it is not reused.
  const revised = await ask({ ...row.payload_json, grant_revision: (row.payload_json.grant_revision as number) + 1 });
  expect(revised).not.toBe(asked.request_id);
  // Another operation under the same key is another request too.
  const other = await ask({ ...row.payload_json, operation: { ...(row.payload_json.operation as Record<string, unknown>), effects: ["deadline", "interview"] } });
  expect(new Set([asked.request_id, revised, other]).size).toBe(3);
  expect(await requests()).toBe(3);
  // A Gmail row naming its offer without the revision (never approvable) is not returned for a retry either.
  await db.pool.query(`UPDATE proposals SET payload_json=payload_json-'grant_revision' WHERE id=$1`, [revised]);
  const fresh = await ask({ ...row.payload_json, grant_revision: (row.payload_json.grant_revision as number) + 1 });
  expect([asked.request_id, revised, other]).not.toContain(fresh);
  expect(await ask({ ...row.payload_json, grant_revision: (row.payload_json.grant_revision as number) + 1 })).toBe(fresh);

  // A key at the full 255 characters: its later requests are found again exactly, never duplicated or colliding, and
  // another long key sharing its first 200 characters (or a LIKE wildcard) is another request.
  const longAsk = (key: string, payload: Record<string, unknown>) => createResourceRequest(db.pool, {
    spaceId: space, ownerUserId: owner, createdByRunId: null, createdByAgentId: null, key,
    payload: payload as Parameters<typeof createResourceRequest>[1]["payload"] });
  const long = `${"k".repeat(254)}a`;
  const changedOp = (effects: string[]) => ({ ...row.payload_json, operation: { ...(row.payload_json.operation as Record<string, unknown>), effects } });
  const first = await longAsk(long, row.payload_json);
  const second = await longAsk(long, changedOp(["deadline"]));
  const third = await longAsk(long, changedOp(["deadline", "interview"]));
  expect(new Set([first, second, third]).size).toBe(3);
  expect([await longAsk(long, row.payload_json), await longAsk(long, changedOp(["deadline"])), await longAsk(long, changedOp(["deadline", "interview"]))])
    .toEqual([first, second, third]);
  const sibling = await longAsk(`${"k".repeat(254)}b`, changedOp(["deadline"]));
  const wildcard = await longAsk(`${"k".repeat(200)}%`, changedOp(["deadline"]));
  expect([first, second, third]).not.toContain(sibling);
  expect([first, second, third, sibling]).not.toContain(wildcard);
  expect(await requests()).toBe(9);
});

it("requires explicit combined owner consent once, then lets current writers set up multiple shared rules and pauses them (kept) on offer revocation", async () => {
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
  expect((await db.pool.query("SELECT status,waiting_on FROM gmail_digests WHERE id=ANY($1::varchar[])", [ids])).rows).toEqual([{ status: "paused", waiting_on: "gmail_resource_authorization_ended" }, { status: "paused", waiting_on: "gmail_resource_authorization_ended" }]);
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
  // Turning reads off withdraws the offer: the Project rule pauses, kept, and turning reads on again revives neither.
  expect((await db.pool.query("SELECT status,waiting_on FROM gmail_digests WHERE id=$1", [rule.digest_id])).rows[0]).toEqual({ status: "paused", waiting_on: "gmail_resource_authorization_ended" });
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

it("a mailbox member can authorize once in Connectors, then the Project owner manages the daily rule until revocation", async () => {
  if (!db.available) return;
  const { run } = await setupAgentHost();
  const { session } = await mainlineSession();
  const turn = await turnIn(run, owner, session, "selected_users", [owner, peer, peer2, viewer]);
  as(peer);
  const connection = await connect(false);
  const base = "/api/v1/me/connectors/gmail";
  const settings = async () => (await app.inject(base)).json();
  const initial = await settings();
  expect(initial.projects).toContainEqual(expect.objectContaining({ id: project, can_offer_application_updates: true }));
  const connected_at = initial.mailboxes[0].connection.connected_at;
  const save = (allow: string[], updates: string[], revoke: string[] = [], members: string[] = []) => app.inject({
    method: "PUT", url: base + "/" + connection + "/projects",
    payload: { connected_at, share_project_results: true, allow, revoke, allow_application_updates: updates, allow_member_reads: members },
  });
  as(owner);
  expect((await save([project], [project])).statusCode).toBe(404);
  as(peer);
  expect((await save([], [project])).statusCode).toBeGreaterThanOrEqual(400);
  const shared = await save([project], [project]);
  expect(shared.statusCode, shared.body).toBe(204);
  expect((await settings()).mailboxes[0]).toMatchObject({ project_ids: [project], application_update_project_ids: [project] });
  const grants = async () => (await callTool(turn, "project.resource_grant.list", {})).body.data;
  const current = await grants();
  // The rule needs the offer alone; members reading the mail itself was not given.
  expect(current.project_gmail).toMatchObject({ delegated_read: false, has_offer: true, push_configured: false, shared_updates: false });
  expect(current.project_gmail.next_step).toContain("Gmail push is not configured");
  expect(current.grants).toMatchObject([{ can_use: true, member_scope: "current" }]);
  const schedule = { kind: "calendar", times: ["07:00"], timezone: "Etc/UTC" };
  const create = () => callTool(turn, "source.gmail.application_updates.project_create", { project_id: project, fallback_check: { mode: "schedule", schedule } });
  const created = await create();
  expect(created.httpStatus, JSON.stringify(created.body)).toBe(200);
  expect(created.body.data).toMatchObject({ state: "created", request_id: null, explanation: expect.stringContaining("Gmail push is not configured") });
  const id = created.body.data.digest_id;
  const target = { category: "gmail_application_update", id };
  const rule = async () => (await db.pool.query("SELECT status,owner_user_id,catch_up_next_at,catch_up_schedule FROM gmail_digests WHERE id=$1", [id])).rows[0];
  expect(await rule()).toMatchObject({ status: "active", owner_user_id: peer, catch_up_schedule: schedule, catch_up_next_at: expect.anything() });
  for (const status of ["paused", "active"]) {
    const set = await callTool(turn, "schedule.set_status", { ...target, status });
    expect(set.httpStatus, JSON.stringify(set.body)).toBe(200);
    expect((await rule()).status).toBe(status);
  }
  const changed = await callTool(turn, "schedule.update", { ...target, schedule: DAILY_0900 });
  expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
  expect((await rule()).catch_up_schedule).toEqual(DAILY_0900);
  await db.pool.query("UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 minute' WHERE id=$1", [id]);
  // The heartbeat hands the check a pool: nothing it does there may send a savepoint outside a transaction, and a run
  // stopped before it finished is still closed there, once.
  await db.pool.query(`INSERT INTO work_run_records (id,space_id,category,item_id,config_version,trigger_source,stage,run_key,started_at)
    VALUES ($1,$2,'gmail_application_update',$3,'v','catch_up','started',$4,now())`, [randomUUID(), space, id, `gmail_catch_up:${id}:1`]);
  const heartbeat = await watchSavepoints(async () => [await startDueApplicationCatchUps(db.pool), await startDueApplicationCatchUps(db.pool)]);
  expect(heartbeat.value).toEqual([1, 0]);
  expect(heartbeat.outside).toEqual([]);
  expect((await db.pool.query("SELECT stage,outcome FROM work_run_records WHERE item_id=$1 ORDER BY started_at", [id])).rows)
    .toEqual([{ stage: "finished", outcome: "unverified" }, { stage: "started", outcome: null }]);
  expect((await save([], [], [project])).statusCode).toBe(204);
  // Revoking keeps the Project rule (paused, waiting for a new offer) and everything it recorded (ADR 0040 §4).
  expect(await rule()).toMatchObject({ status: "paused", catch_up_next_at: null });
  expect((await grants()).project_gmail).toMatchObject({ delegated_read: false, has_offer: false, shared_updates: true });
  expect((await save([project], [], [], [project])).statusCode).toBe(204);
  expect((await grants()).project_gmail).toMatchObject({ delegated_read: true, has_offer: false });
  expect((await create()).httpStatus).toBe(409);
  expect((await save([project], [project])).statusCode).toBe(204);
  expect((await grants()).project_gmail).toMatchObject({ delegated_read: true, has_offer: true, shared_updates: true });
  // A new offer does not revive it by itself.
  expect((await rule()).status).toBe("paused");
  expect((await save([project], [project])).statusCode).toBe(204);
  const live = (await grants()).grants[0];
  expect(live.revision).toBe(0);
  await ok(action("project.resource_grant.save", { project_id: project, grant_id: live.grant_id, expected_revision: live.revision,
    resource_kind: "gmail_mailbox", resource_id: connection, purposes: ["application_update"], member_scope: "current", max_tasks: 1 }));
  expect((await save([project], [project])).statusCode).toBe(409);
  expect((await grants()).grants[0].max_tasks).toBe(1);
  expect((await db.pool.query("SELECT id FROM proposals WHERE proposal_type IN ('project_resource_request','gmail_monitor_create')")).rows).toHaveLength(0);
});
