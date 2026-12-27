import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  GmailMonitoringStatusOutputSchema, MONITORING_CATEGORIES, MonitoringStatusListOutputSchema, type MonitoringCategory, type RainverPlugin,
} from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedRun, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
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
import { changeGmailMailboxStatus } from "../src/modules/sources/gmail/gmailConnections.js";
import { listGmailMailboxFaults, recordGmailConnectionFault, resolveGmailConnectionFaults } from "../src/modules/sources/gmail/gmailConnectionFaults.js";
import { explainGmailMailbox, gmailMonitoringStatus } from "../src/modules/sources/gmail/gmailMonitoringStatusTool.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { proposeGmailMonitor } from "../src/modules/sources/gmail/gmailMonitorProposal.js";
import { PgDailyReportSettingsRepository } from "../src/modules/dailyReports/repository.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { AgentRunRecord } from "../src/modules/runs/repository.js";

// `source.gmail.monitoring.status` and `monitoring.status.list` on real PostgreSQL with the real OAuth routes, operation
// core and Agent tool gateway. Only Google is stubbed at globalThis.fetch (no real account or mailbox); rules, consents and
// other members' mailboxes are seeded as rows, since what is under test is how they are read, bounded and explained.
const db = useTestDatabase(import.meta.filename);
const CLIENT_ID = "gmail-client.apps.googleusercontent.com";
const READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const plugin = BUILT_IN_PLUGINS.find((p) => p.id === "phd_application") as RainverPlugin;

let config: ServerConfig, app: ReturnType<typeof buildModuleServer>;
let space: string, owner: string, peer: string, project: string;
const google = { calls: [] as string[], sub: "2001", email: "owner@gmail.example" };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const idToken = (sub: string) => `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.sig`;

beforeAll(async () => {
  if (!db.available) return;
  await migrateOperationPlugin(db.pool, plugin);
});

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "credentials", "source_request_quota_state", "jobs", "source_connectors", "source_providers"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); peer = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await member(peer);
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-gmail-status-")),
    GMAIL_OAUTH_CLIENT_ID: CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule, contentAccessModule, proposalsModule]);
  createPluginHost([plugin]).activate(app, config);
  await app.ready();
  as(owner);
  __setGmailOAuthGuardForTests(publicAddressGuard);
  __setGmailProfileGuardForTests(publicAddressGuard);
  Object.assign(google, { calls: [], sub: "2001", email: "owner@gmail.example" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    google.calls.push(String(url));
    if (String(url) === "https://oauth2.googleapis.com/token") return json({ access_token: `ya29.access-${randomUUID()}`, expires_in: 3599, token_type: "Bearer",
      scope: `openid ${READONLY}`, id_token: idToken(google.sub), refresh_token: `1//refresh-${randomUUID()}` });
    if (new URL(String(url)).pathname.endsWith("/profile")) return json({ emailAddress: google.email, historyId: "1000" });
    throw new Error(`unexpected Google request ${String(url)}`);
  });
});
afterEach(async () => {
  __setAuthIdentityForTests(null);
  __setGmailOAuthGuardForTests(null);
  __setGmailProfileGuardForTests(null);
  vi.restoreAllMocks();
  await app?.close();
});

function as(userId: string) { __setAuthIdentityForTests({ spaceId: space, userId }); }
const action = (id: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `/api/v1/actions/${id}`, headers: { "idempotency-key": randomUUID() }, payload });
const get = async (url: string) => {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
/** A Space member who reads the Project. */
async function member(user: string, inProject = true) {
  await seedSpaceMember(db.pool, { space, user });
  if (inProject) await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
    [randomUUID(), space, project, user]);
}
/** Connects the signed-in person's mailbox through the real OAuth routes (Google synthetic) with Agent reads on. */
async function connect(sub = google.sub, email = google.email): Promise<string> {
  Object.assign(google, { sub, email });
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: {} });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const res = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(res.headers.location)).searchParams.get("gmail")).toBe("connected");
  const id = (await db.pool.query(`SELECT id FROM gmail_connections WHERE space_id=$1 AND google_subject=$2`, [space, sub])).rows[0].id;
  expect((await action("source.gmail.connection.set_agent_read", { connection_id: id, enabled: true })).statusCode).toBe(200);
  return id;
}

/** A running `manual` turn of `user` in their private conversation of the Project (or outside any Project). */
async function privateTurn(user: string, tools: string[] = [], inProject = true): Promise<string> {
  const id = randomUUID(), session = randomUUID();
  await seedRun(db.pool, { id, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, user, inProject ? project : null]);
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$5::jsonb WHERE id=$1`,
    [id, user, inProject ? project : null, session, JSON.stringify({ tool_grants: tools.map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: false })) })]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, id]);
  return id;
}
/** A Room of the Project read by `members`; a turn of `user` there, read by each of them. */
async function roomTurn(user: string, members: string[], tools: string[] = []) {
  const room = randomUUID(), session = randomUUID(), id = randomUUID();
  await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at,is_mainline) VALUES ($1,$2,$3,$4,'Room','active',now(),now(),false)`, [room, space, project, user]);
  for (const reader of members) await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, room, reader]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  await seedRun(db.pool, { id, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='selected_users',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$5::jsonb WHERE id=$1`,
    [id, user, project, session, JSON.stringify({ tool_grants: tools.map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: false })) })]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, id]);
  for (const reader of members.filter((reader) => reader !== user)) await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
    VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), space, id, reader, user]);
  return { run: id, session };
}
/** The Agent tool gateway exactly as a runtime calls it: its output is checked against the action's declared schema. */
const viaGateway = async (runId: string, name: string, args: Record<string, unknown> = {}) => {
  const run = (await db.pool.query<AgentRunRecord>(`SELECT * FROM runs WHERE id=$1`, [runId])).rows[0]!;
  return new CliAgentToolTransport(config, { actionEventSink: async () => {} }).call(run, { id: randomUUID(), name, arguments: args });
};
const status = async (runId: string) => {
  const result = await gmailMonitoringStatus(db.pool, config, runId, space);
  // Whatever it lists has to fit the declared output, or the gateway refuses it as invalid output.
  GmailMonitoringStatusOutputSchema.parse(result);
  return result.modelResult as any;
};
const list = async (runId: string, input: Record<string, unknown> = {}) => {
  const result = await listMonitoringStatus(db.pool, config, runId, space, input);
  MonitoringStatusListOutputSchema.parse(result);
  return result.modelResult as any;
};
/** Every item of the selection, page after page, as an Agent following `next_cursor` would read them. */
async function everything(runId: string, categories: MonitoringCategory[]) {
  const items: any[] = [];
  let cursor: string | undefined, first: any;
  for (let page = 0; page < 50; page++) {
    const next = await list(runId, { categories, limit: 50, ...(cursor ? { cursor } : {}) });
    first ??= next;
    items.push(...next.items);
    if (!next.next_cursor) break;
    cursor = next.next_cursor;
  }
  return { first, items };
}

// ------------------------------------------------------------------------------------------------- Seeded rows

const agents = new Map<string, { agent: string; session: string }>();
/** One Agent and private conversation per person, for the rules seeded for them. */
async function home(user: string) {
  const key = `${space}:${user}`;
  if (!agents.has(key)) {
    const agent = randomUUID(), session = randomUUID();
    await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space, owner: user, name: "Updates Agent", now: new Date().toISOString() });
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, user, project]);
    agents.set(key, { agent, session });
  }
  return agents.get(key)!;
}
/** Another mailbox row of `user` (another Google account), connected or refused by Google. */
async function mailboxRow(user: string, input: { status?: "active" | "reauth_required"; email?: string } = {}): Promise<string> {
  const id = randomUUID(), credential = input.status === "reauth_required" ? null : randomUUID();
  if (credential) await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at)
    VALUES ($1,$2,$3,'Gmail','gmail_oauth','seeded:not-a-secret','[]'::jsonb,'{}'::jsonb,now(),now())`, [credential, space, user]);
  await db.pool.query(`INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,agent_read_enabled,connected_at,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8::jsonb,true,now(),clock_timestamp(),now())`,
    [id, space, user, `sub-${id}`, input.email ?? `${id.slice(0, 8)}@gmail.example`, credential, input.status ?? "active", JSON.stringify(["openid", READONLY])]);
  return id;
}
/** A live application-update consent of the mailbox's owner for this Project. */
async function liveGrant(user: string, connection: string): Promise<string> {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO plugin_data_grants (id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,
      project_id,connection_id,connection_generation,purpose,created_at,updated_at)
    VALUES ($1,$2,'core:gmail_digest','read','sensitive','project',$3,$3,'1',repeat('a',64),'{}'::jsonb,'active',$4,$5,1,'application_update',now(),now())`, [id, space, user, project, connection]);
  return id;
}
/**
 * An automatic application update of `user` on `connection` in the Project: `shared` posts to a Room (the Project
 * sees it); an ended one carries `code` (what ended it) and ended `endedAgo`; an active one gets a live consent.
 */
async function applicationRule(user: string, connection: string, input: { status?: "active" | "ended"; code?: string | null; endedAgo?: string; createdAgo?: string; shared?: boolean; notice?: string; rebuilds?: string } = {}) {
  const id = randomUUID(), { agent, session } = await home(user);
  const status = input.status ?? "active";
  const grant = status === "active" ? await liveGrant(user, connection) : null;
  await db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,grant_id,last_error_code,ended_at,
      effects,runtime_binding,notice_session_id,rebuilt_from_digest_id,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'application',$9::varchar,now(),$10,$11,CASE WHEN $9::varchar='ended' THEN now()-$12::interval END,'["offer"]','{"agent_name":"A","model_label":"m"}',$13,
      $15,now()-$14::interval,now())`,
    [id, space, user, connection, project, session, agent, randomUUID(), status, grant, input.code ?? null, input.endedAgo ?? "1 day", input.shared === false ? null : input.notice ?? session,
      input.createdAgo ?? "10 days", input.rebuilds ?? null]);
  return id;
}

// --------------------------------------------------------------------------------------------------------- Tests

it("bounds every Gmail section after its read rule, says what was cut, lets the unified list page through all of it, and fits the gateway's output in private and shared turns", async () => {
  const mine = await connect();
  // Twenty-one more mailboxes of the owner (one with a 320-character address) and twenty-five of their own rules.
  const long = `${"l".repeat(300)}@gmail.example`.padEnd(320, "x");
  const longBox = await mailboxRow(owner, { email: long });
  for (let i = 0; i < 20; i++) await mailboxRow(owner, { status: "reauth_required" });
  const own: string[] = [];
  for (let i = 0; i < 25; i++) own.push(await applicationRule(owner, mine, { status: "ended", endedAgo: `${i + 1} hours`, createdAgo: `${i + 2} days` }));
  // Other members' shared automations: three in force (peer's), fifty-five that ended when Google refused their mailbox.
  const others: string[] = [];
  for (let i = 0; i < 3; i++) others.push(await applicationRule(peer, await mailboxRow(peer)));
  for (let i = 0; i < 55; i++) {
    const user = randomUUID();
    await member(user);
    others.push(await applicationRule(user, await mailboxRow(user, { status: "reauth_required" }), { status: "ended", code: "gmail_reauth_required" }));
  }
  // A new-mail monitor and two summaries on the long address.
  const { agent, session } = await home(owner);
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'paused',now(),0,now(),now())`, [randomUUID(), space, owner, longBox]);
  const summary = (kind: "daily" | "rule") => db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,
      local_time,time_zone,next_run_at,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',now(),$10,$11,$12,now(),now())`,
    [randomUUID(), space, owner, longBox, project, session, agent, randomUUID(), kind, kind === "daily" ? "08:30" : null, kind === "daily" ? "Europe/Berlin" : null,
      kind === "daily" ? new Date(Date.now() + 3600_000).toISOString() : null]);
  await summary("daily"); await summary("rule");

  // The conversation tool, where only the owner reads: each section at its own bound, and every cut section named.
  const ownTurn = await privateTurn(owner, ["source.gmail.monitoring.status", "monitoring.status.list"]);
  const alone = await status(ownTurn);
  expect(alone.mailboxes).toHaveLength(20);
  expect(alone.application_updates).toHaveLength(20);
  expect(alone.project_automations).toHaveLength(50);
  expect(alone.truncated.sort()).toEqual(["application_updates", "mailboxes", "project_automations"]);
  expect(alone.next_step).toContain("monitoring.status.list");
  // Live ones come first, so a cut never hides one in force behind an ended one.
  expect(alone.project_automations.slice(0, 3).map((rule: any) => rule.status)).toEqual(["active", "active", "active"]);
  expect(alone.project_automations.slice(3).every((rule: any) => rule.status === "ended" && rule.ended_cause === "authorization_lost")).toBe(true);
  expect(alone.mailboxes.find((box: any) => box.mailbox_email === long)).toMatchObject({ monitored: false, mode: "off" });

  // The same through the real gateway, in the private turn and in a Room every reader of which reads the Project.
  const privately = await viaGateway(ownTurn, "source.gmail.monitoring.status");
  expect(JSON.stringify(privately)).not.toContain("invalid_output");
  expect(JSON.stringify(privately)).toContain("\"truncated\"");
  const room = await roomTurn(owner, [owner, peer], ["source.gmail.monitoring.status", "monitoring.status.list"]);
  const shared = await status(room.run);
  expect(shared).not.toHaveProperty("mailboxes");
  expect(shared.application_updates).toHaveLength(20);
  expect(shared.project_automations).toHaveLength(50);
  expect(JSON.stringify(shared)).not.toContain("@gmail.example");
  const inRoom = await viaGateway(room.run, "source.gmail.monitoring.status");
  expect(JSON.stringify(inRoom)).not.toContain("invalid_output");
  expect(JSON.stringify(await viaGateway(room.run, "monitoring.status.list", { categories: ["gmail_application_update"] }))).not.toContain("invalid_output");

  // The unified list reads past the tool's bounds and pages through every entry once; nothing is marked cut that is all there.
  const boxes = await everything(ownTurn, ["gmail_mailbox"]);
  expect(boxes.first).toMatchObject({ counts: { gmail_mailbox: 22 }, truncated: [] });
  expect(new Set(boxes.items.map((item) => item.id)).size).toBe(22);
  // A mailbox's id is its connection's (short, so the cursor stays short); the address is its title, cut to fit.
  // Its only monitor is paused by its owner: paused, not merely off.
  expect(boxes.items.find((item) => item.id === longBox)).toMatchObject({ title: long.slice(0, 300), state: "paused", delivery: "manual", next_run_at: null });
  expect(boxes.items.some((item) => item.id.includes("@"))).toBe(false);
  const rules = await everything(ownTurn, ["gmail_application_update"]);
  expect(rules.first).toMatchObject({ counts: { gmail_application_update: 25 + 58 }, truncated: [] });
  expect(new Set(rules.items.map((item) => item.id))).toEqual(new Set([...own, ...others]));
  expect(rules.items.filter((item) => item.owner === "other" && item.state === "needs_owner")).toHaveLength(55);
  const roomRules = await everything(room.run, ["gmail_application_update"]);
  expect(roomRules.items).toHaveLength(25 + 58);
  // Titles and cadences fit their fields, and a summary that follows its monitors never says "daily at null null".
  const summaries = (await everything(ownTurn, ["gmail_monitor", "gmail_digest"])).items;
  expect(summaries.map((item) => item.title.length).every((length: number) => length <= 300)).toBe(true);
  expect(summaries.filter((item) => item.category === "gmail_digest").map((item) => item.cadence).sort())
    .toEqual(["every day at 08:30 (Europe/Berlin)", "when a new-mail monitor of the mailbox matches"]);
  expect(JSON.stringify(summaries)).not.toContain("null null");
  expect(summaries.find((item) => item.cadence?.startsWith("when"))).toMatchObject({ next_run_at: null, state: "active" });
});

it("an on-demand mailbox is listed by both tools with its authorization faults, never as monitored; an operator fault outranks a working check", async () => {
  const mine = await connect();
  expect((await db.pool.query(`SELECT 1 FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [mine])).rows).toEqual([]);
  const turn = await privateTurn(owner);
  const box = async () => (await status(turn)).mailboxes[0];
  const item = async () => (await list(turn, { categories: ["gmail_mailbox"] })).items[0];
  expect(await box()).toMatchObject({ monitored: false, mode: "off", push: null, next_check_at: null, check_interval_seconds: null, last_error_code: null,
    explanation: expect.stringContaining("neither real-time nor scheduled") });
  expect((await status(turn)).next_step).toContain("monitored false");
  expect(await item()).toMatchObject({ id: mine, state: "off", delivery: "manual", cadence: null, next_run_at: null, last_error_code: null });
  // A renewal that failed for a temporary reason during an on-demand read: said, and not the owner's to fix.
  await recordGmailConnectionFault(db.pool, [mine], { faultClass: "transient", code: "gmail_google_unavailable", source: "token_refresh" });
  expect(await box()).toMatchObject({ monitored: false, last_error_code: "gmail_google_unavailable", faults: [expect.objectContaining({ next_step: "wait" })] });
  expect(await item()).toMatchObject({ state: "failing", delivery: "manual", last_error_code: "gmail_google_unavailable" });
  // Google refuses the instance's OAuth client: the operator's, named as such.
  await recordGmailConnectionFault(db.pool, [mine], { faultClass: "configuration_unavailable", code: "gmail_oauth_client_rejected", source: "token_refresh" });
  expect(await box()).toMatchObject({ last_error_code: "gmail_oauth_client_rejected", explanation: expect.stringContaining("Only the person who runs the instance") });
  expect(await item()).toMatchObject({ state: "needs_operator", last_error_code: "gmail_oauth_client_rejected" });
  await resolveGmailConnectionFaults(db.pool, [mine], "automatic");
  expect(await item()).toMatchObject({ state: "off", last_error_code: null });
  // Google refuses the mailbox itself: its owner reconnects.
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [mine])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  expect(await box()).toMatchObject({ monitored: false, last_error_code: "gmail_reauth_required", explanation: expect.stringContaining("reconnects it") });
  expect(await item()).toMatchObject({ state: "needs_owner", delivery: "manual", last_error_code: "gmail_reauth_required" });

  // A monitored mailbox whose checks still pass on an earlier access token while the client is refused is not "active".
  const checked = await connect("2002", "second@gmail.example");
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [randomUUID(), space, owner, checked]);
  await db.pool.query(`INSERT INTO gmail_mailbox_sync_states (gmail_connection_id,space_id,owner_user_id,state,history_id,recovery_partial,failure_count,next_poll_at,last_attempt_at,last_success_at,monitoring_since,created_at,updated_at)
    VALUES ($1,$2,$3,'ok','1000',false,0,now()+interval '4 minutes',now()-interval '1 minute',now()-interval '1 minute',now()-interval '1 hour',now(),now())`, [checked, space, owner]);
  const checkedItem = async () => (await list(turn, { categories: ["gmail_mailbox"] })).items.find((entry: any) => entry.id === checked);
  expect(await checkedItem()).toMatchObject({ state: "active", last_error_code: null });
  await recordGmailConnectionFault(db.pool, [checked], { faultClass: "configuration_unavailable", code: "gmail_oauth_client_rejected", source: "token_refresh" });
  expect(await checkedItem()).toMatchObject({ state: "needs_operator", last_error_code: "gmail_oauth_client_rejected" });
  expect((await status(turn)).mailboxes.find((entry: any) => entry.mailbox_email === "second@gmail.example"))
    .toMatchObject({ monitored: true, explanation: expect.stringContaining("checks work only while access Google issued earlier lasts") });
});

it("a new card replaces an owed rule everywhere, and a deliberate stop or lost Project access owes nothing; a refusal never revives anything", async () => {
  const mailbox = await connect();
  const room = await roomTurn(owner, [owner, peer]);
  const lost = await applicationRule(owner, mailbox, { status: "ended", code: "gmail_reauth_required", endedAgo: "2 days", createdAgo: "20 days", notice: room.session });
  const ownTurn = await privateTurn(owner);
  const peerTurn = await privateTurn(peer);
  const views = async () => {
    as(owner);
    const ownRules = (await get("/api/v1/sources/gmail/digests")).digests as any[];
    const connection = (await get("/api/v1/sources/gmail/connections")).connections[0];
    as(peer);
    const projectList = (await get(`/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}`)).data;
    as(owner);
    const item = (result: any, id: string) => result.items.find((entry: any) => entry.id === id);
    return {
      detail: (await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === lost),
      summary: item(await list(ownTurn, { categories: ["gmail_application_update"] }), lost),
      peerSummary: item(await list(peerTurn, { categories: ["gmail_application_update"] }), lost),
      roomSummary: item(await list(room.run, { categories: ["gmail_application_update"] }), lost),
      attention: ownRules.find((rule) => rule.id === lost)?.attention ?? null,
      owed: connection.application_updates_need_new_card,
      ended: projectList.ended.find((rule: any) => rule.digest_id === lost) ?? null,
    };
  };
  // Owed: Google refused the mailbox and it is connected again; only a new card restarts it.
  expect(await views()).toMatchObject({
    detail: { status: "ended", ended_cause: "authorization_lost", last_error_code: "gmail_reauth_required", explanation: expect.stringContaining("does not restart it") },
    summary: { state: "needs_owner" }, peerSummary: { state: "needs_owner", owner: "other" }, roomSummary: { state: "needs_owner" },
    attention: "new_card", owed: 1, ended: { action: "owner_new_card", reason: "gmail_reauth_required" },
  });

  // Another, independent automation of the same mailbox and Project (ADR 0039 §3) replaces nothing: the ended one stays owed.
  const independent = await applicationRule(owner, mailbox, { createdAgo: "2 hours", notice: room.session });
  expect(await views()).toMatchObject({ detail: { ended_cause: "authorization_lost" }, attention: "new_card", ended: { action: "owner_new_card" } });
  await db.pool.query(`UPDATE gmail_digests SET status='ended',ended_at=now() WHERE id=$1`, [independent]);
  await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),revoked_by_user_id=$2 WHERE purpose='application_update' AND connection_id=$1 AND status='active'`, [mailbox, owner]);
  // The owner confirms a card setting it up again: within the same 30 days the old one is replaced, never "needs owner" beside the new one.
  const renewed = await applicationRule(owner, mailbox, { createdAgo: "1 hour", notice: room.session, rebuilds: lost });
  const replaced = await views();
  expect(replaced).toMatchObject({ detail: { status: "ended", ended_cause: "replaced", explanation: expect.stringContaining("replaced") },
    summary: { state: "ended" }, roomSummary: { state: "ended" }, attention: null, owed: 0, ended: null });
  // Others see only the Project's new rule: a replaced one is nobody's to act on, so it leaves their list as it leaves the Project's.
  expect(replaced.peerSummary).toBeUndefined();
  expect((await list(peerTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === renewed)).toMatchObject({ state: "active", owner: "other" });

  // The new one is refused by Google in turn: it is owed, the replaced one stays replaced.
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [mailbox])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [renewed])).rows[0]).toEqual({ status: "ended", last_error_code: "gmail_reauth_required" });
  expect((await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === renewed)).toMatchObject({ ended_cause: "authorization_lost" });
  expect((await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === lost)).toMatchObject({ ended_cause: "replaced" });
  expect((await list(peerTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === renewed)).toMatchObject({ state: "needs_owner" });
  // Reconnecting restores the mailbox only: nothing ended comes back, no consent is revived.
  await connect();
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE status<>'ended'`)).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE status='active' AND purpose='application_update'`)).rows[0].n).toBe(0);
  const owedRenewed = async () => (await list(ownTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === renewed);
  expect(await owedRenewed()).toMatchObject({ state: "needs_owner" });

  // The owner turns Agent reads off: a deliberate stop, so nothing is owed — for them, for the Project and on the connector.
  expect((await action("source.gmail.connection.set_agent_read", { connection_id: mailbox, enabled: false })).statusCode).toBe(200);
  expect(await owedRenewed()).toMatchObject({ state: "ended" });
  expect((await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === renewed)).toMatchObject({ ended_cause: "stopped",
    explanation: expect.stringContaining("nothing is owed") });
  as(peer);
  const stoppedList = (await get(`/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}`)).data;
  expect(stoppedList.ended).toEqual([expect.objectContaining({ digest_id: renewed, action: "stopped" })]);
  as(owner);
  expect((await get("/api/v1/sources/gmail/connections")).connections[0].application_updates_need_new_card).toBe(0);
  // Reads on again within the 30 days: the owner gave it up, durably — it is not owed again, and nothing is revived.
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [renewed])).rows[0]).toEqual({ status: "ended", last_error_code: "gmail_digest_consent_ended" });
  expect((await action("source.gmail.connection.set_agent_read", { connection_id: mailbox, enabled: true })).statusCode).toBe(200);
  expect(await owedRenewed()).toMatchObject({ state: "ended" });
  expect((await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === renewed)).toMatchObject({ ended_cause: "stopped" });
  expect((await get("/api/v1/sources/gmail/connections")).connections[0].application_updates_need_new_card).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE status='active' AND purpose='application_update'`)).rows[0].n).toBe(0);
});

it("a disconnect after a refusal gives up what it ended for good, while a plain reconnect keeps it owed; an old resolved refusal asks nothing after a deliberate disconnect", async () => {
  const mailbox = await connect();
  const room = await roomTurn(owner, [owner, peer]);
  const ownTurn = await privateTurn(owner);
  const peerTurn = await privateTurn(peer);
  const rule = await applicationRule(owner, mailbox, { notice: room.session });
  const refuse = () => withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [mailbox])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  const disconnect = async () => expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  const ownItem = async () => (await list(ownTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === rule);
  const peerItem = async () => (await list(peerTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === rule);
  await refuse();
  expect(await ownItem()).toMatchObject({ state: "needs_owner" });
  // A plain reconnect (which also ends consents) keeps it owed.
  await connect();
  expect(await ownItem()).toMatchObject({ state: "needs_owner" });
  // The owner then disconnects on purpose: given up, and an old refusal closed by the reconnect no longer says "reconnect".
  await disconnect();
  expect(await ownItem()).toMatchObject({ state: "ended" });
  expect(await peerItem()).toMatchObject({ state: "ended" });
  const faults = (await status(ownTurn)).mailboxes[0].faults;
  expect(faults.length).toBeGreaterThan(0);
  expect(faults.every((fault: any) => fault.next_step === "none")).toBe(true);
  // Reconnected with reads on within the 30 days: still ended, nothing owed, nothing revived.
  await connect();
  expect(await ownItem()).toMatchObject({ state: "ended" });
  expect(await peerItem()).toMatchObject({ state: "ended" });
  expect((await status(ownTurn)).application_updates.find((entry: any) => entry.digest_id === rule)).toMatchObject({ ended_cause: "stopped" });
  expect((await get("/api/v1/sources/gmail/connections")).connections[0].application_updates_need_new_card).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE status<>'ended'`)).rows[0].n).toBe(0);

  // Refused while still refused, the owner disconnects: the same.
  const second = await applicationRule(owner, mailbox, { notice: room.session, createdAgo: "1 hour" });
  await refuse();
  expect((await list(ownTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === second)).toMatchObject({ state: "needs_owner" });
  await disconnect();
  await connect();
  expect((await list(ownTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === second)).toMatchObject({ state: "ended" });
});

it("only a card setting the rule up again replaces it, and where others read only a shared card does: a private one neither hides the shared rule's end nor is hinted at", async () => {
  const mailbox = await connect();
  const room = await roomTurn(owner, [owner, peer]);
  const lost = await applicationRule(owner, mailbox, { status: "ended", code: "gmail_reauth_required", endedAgo: "2 days", createdAgo: "20 days", notice: room.session });
  const ownTurn = await privateTurn(owner);
  const peerTurn = await privateTurn(peer);
  const projectEnded = async () => {
    as(peer);
    const data = (await get(`/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}`)).data;
    as(owner);
    return data.ended.find((rule: any) => rule.digest_id === lost) ?? null;
  };
  const own = async () => (await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === lost);
  const inRoom = async () => (await status(room.run)).application_updates.find((rule: any) => rule.digest_id === lost);
  const peerItem = async () => (await list(peerTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === lost);
  // A shared card on another mailbox of the owner checks other mail: it replaces nothing.
  const other = await mailboxRow(owner);
  await applicationRule(owner, other, { createdAgo: "1 hour", notice: room.session });
  expect(await own()).toMatchObject({ ended_cause: "authorization_lost" });
  expect(await projectEnded()).toMatchObject({ action: "owner_new_card" });
  expect((await get("/api/v1/sources/gmail/connections")).connections.find((c: any) => c.id === mailbox).application_updates_need_new_card).toBe(1);
  // A private card setting it up again: the owner alone sees it replaced; the Project still sees its shared rule ended and owed.
  const privateCard = await applicationRule(owner, mailbox, { createdAgo: "30 minutes", shared: false, rebuilds: lost });
  expect(await own()).toMatchObject({ ended_cause: "replaced" });
  expect(await inRoom()).toMatchObject({ ended_cause: "authorization_lost" });
  expect(await peerItem()).toMatchObject({ state: "needs_owner", owner: "other" });
  expect(await projectEnded()).toMatchObject({ action: "owner_new_card" });
  expect(JSON.stringify(await list(peerTurn, { categories: ["gmail_application_update"] }))).not.toContain(privateCard);
  expect(JSON.stringify(await status(room.run))).not.toContain(privateCard);
  // A shared card on the same mailbox replaces it for everyone.
  await db.pool.query(`UPDATE gmail_digests SET status='ended',ended_at=now(),last_error_code=NULL WHERE id=$1`, [privateCard]);
  await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),revoked_by_user_id=$2 WHERE purpose='application_update' AND connection_id=$1 AND status='active'`, [mailbox, owner]);
  await applicationRule(owner, mailbox, { createdAgo: "1 minute", notice: room.session, rebuilds: lost });
  expect(await inRoom()).toMatchObject({ ended_cause: "replaced" });
  expect(await projectEnded()).toBeNull();
  expect(await peerItem()).toBeUndefined();
});

it("a mailbox monitored once and now checked by nothing is judged by its connection and faults, with its last check kept: paused, refused, operator and plain off are told apart", async () => {
  const mailbox = await connect();
  // Monitored before (a cursor row with a last check), every rule since ended: nothing wanted now.
  await db.pool.query(`INSERT INTO gmail_mailbox_sync_states (gmail_connection_id,space_id,owner_user_id,state,history_id,recovery_partial,failure_count,next_poll_at,last_attempt_at,last_success_at,monitoring_since,created_at,updated_at)
    VALUES ($1,$2,$3,'ok','1000',false,0,now()+interval '4 minutes',now()-interval '2 days',now()-interval '2 days',now()-interval '9 days',now(),now())`, [mailbox, space, owner]);
  const turn = await privateTurn(owner);
  const box = async () => (await status(turn)).mailboxes[0];
  const item = async () => (await list(turn, { categories: ["gmail_mailbox"] })).items[0];
  const before = await box();
  expect(before).toMatchObject({ monitored: false, mode: "off", push: null, next_check_at: null, check_interval_seconds: null, last_error_code: null,
    explanation: expect.stringContaining("monitored before") });
  expect(before.last_success_at).not.toBeNull();
  expect((await status(turn)).next_step).toContain("monitored false");
  expect(await item()).toMatchObject({ id: mailbox, state: "off", delivery: "manual", next_run_at: null });
  // A paused monitor: paused by its owner, not a fault and not merely off.
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'paused',now(),0,now(),now())`, [randomUUID(), space, owner, mailbox]);
  expect(await box()).toMatchObject({ monitored: false, paused_monitors: 1, explanation: expect.stringContaining("paused") });
  expect(await item()).toMatchObject({ state: "paused", last_error_code: null });
  // An open operator fault from an on-demand read: the operator's, never "off".
  await recordGmailConnectionFault(db.pool, [mailbox], { faultClass: "configuration_unavailable", code: "gmail_oauth_client_rejected", source: "token_refresh" });
  expect(await box()).toMatchObject({ monitored: false, last_error_code: "gmail_oauth_client_rejected", explanation: expect.stringContaining("Only the person who runs the instance") });
  expect(await item()).toMatchObject({ state: "needs_operator", last_error_code: "gmail_oauth_client_rejected" });
  await resolveGmailConnectionFaults(db.pool, [mailbox], "automatic");
  // Google refuses the mailbox: its owner reconnects (and then resumes the paused monitor).
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [mailbox])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  const refused = await box();
  expect(refused).toMatchObject({ monitored: false, mode: "off", last_error_code: "gmail_reauth_required", explanation: expect.stringContaining("reconnects it") });
  expect(refused.explanation).not.toContain("not a fault");
  expect(await item()).toMatchObject({ state: "needs_owner", last_error_code: "gmail_reauth_required" });
  // The one sentence for a status in mode off never calls a refused or operator-blocked mailbox fine either.
  const off = { connection_id: mailbox, state: "ok", mode: "off", push: "not_configured", last_push_at: null, push_expires_at: null, last_success_at: null, last_attempt_at: null,
    next_check_at: null, check_interval_seconds: null, quota_paced: false, cooling_down: false, failure_count: 0, recovery_partial: false, push_error_code: null,
    application_updates_need_new_card: 0 } as const;
  expect(explainGmailMailbox({ ...off, last_error_code: "gmail_reauth_required" })).toContain("reconnects it");
  expect(explainGmailMailbox({ ...off, last_error_code: "gmail_credential_unreadable" })).toContain("Only the person who runs the instance");
  expect(explainGmailMailbox({ ...off, last_error_code: null })).toContain("not a fault");
});

it("the account's fault history merges one episode across Space rows, never two independent faults of one row", async () => {
  const first = await mailboxRow(owner), sibling = await mailboxRow(owner);
  const episode = async (ids: string[]) => {
    await recordGmailConnectionFault(db.pool, ids, { faultClass: "transient", code: "gmail_google_unavailable", source: "token_refresh" });
    await resolveGmailConnectionFaults(db.pool, ids, "automatic");
  };
  // One episode recorded on both rows, then a second, independent one on the first row seconds later.
  await episode([first, sibling]);
  await episode([first]);
  const listed = await listGmailMailboxFaults(db.pool, [first, sibling], { status: "active", needNewCard: 0 });
  expect(listed).toHaveLength(2);
  expect(listed.map((fault) => fault.occurrences)).toEqual([1, 1]);
  // Two rows of one episode alone are one entry.
  expect(await listGmailMailboxFaults(db.pool, [sibling, first], { status: "active", needNewCard: 0 }).then((rows) => rows.length)).toBe(2);
  const solo = await mailboxRow(owner), soloSibling = await mailboxRow(owner);
  await episode([solo, soloSibling]);
  expect(await listGmailMailboxFaults(db.pool, [solo, soloSibling], { status: "active", needNewCard: 0 })).toHaveLength(1);
});

it("a rule ended by hand or with its owner's Project access owes nothing, and a summary's own owed state follows the same rule", async () => {
  const mailbox = await connect();
  const room = await roomTurn(peer, [peer, owner]);
  // The peer's own refused rule, then the peer leaves the Project: the Project sees it stopped, not waiting for them.
  const peerBox = await mailboxRow(peer, { status: "reauth_required" });
  const peers = await applicationRule(peer, peerBox, { status: "ended", code: "gmail_reauth_required", notice: room.session });
  const ownTurn = await privateTurn(owner);
  const ruleOf = async (id: string) => (await list(ownTurn, { categories: ["gmail_application_update"] })).items.find((entry: any) => entry.id === id);
  expect(await ruleOf(peers)).toMatchObject({ state: "needs_owner", owner: "other" });
  await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  expect(await ruleOf(peers)).toMatchObject({ state: "ended" });
  expect((await status(ownTurn)).project_automations.find((rule: any) => rule.digest_id === peers)).toMatchObject({ ended_cause: "stopped" });

  // The owner ends a rule by hand that carried a refusal code from an earlier attempt: its reason is not kept as owed.
  const running = await applicationRule(owner, mailbox, { notice: room.session });
  await db.pool.query(`UPDATE gmail_digests SET last_error_code='gmail_reauth_required' WHERE id=$1`, [running]);
  expect((await action("source.gmail.digest.end", { digest_id: running })).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [running])).rows[0]).toEqual({ status: "ended", last_error_code: null });
  expect(await ruleOf(running)).toMatchObject({ state: "ended" });
  expect((await status(ownTurn)).application_updates.find((rule: any) => rule.digest_id === running)).toMatchObject({ ended_cause: "stopped" });

  // A daily summary Google's refusal ended is owed until a newer one replaces it.
  const { agent, session } = await home(owner);
  const daily = async (status: "active" | "ended", ago: string, rebuilds: string | null = null) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,local_time,time_zone,
        last_error_code,ended_at,rebuilt_from_digest_id,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'daily',$9::varchar,now(),'07:00','UTC',$10,CASE WHEN $9::varchar='ended' THEN now()-interval '1 day' END,$12,now()-$11::interval,now())`,
      [id, space, owner, mailbox, project, session, agent, randomUUID(), status, status === "ended" ? "gmail_reauth_required" : null, ago, rebuilds]);
    return id;
  };
  const old = await daily("ended", "5 days");
  const digestOf = async (id: string) => (await list(ownTurn, { categories: ["gmail_digest"] })).items.find((entry: any) => entry.id === id);
  expect(await digestOf(old)).toMatchObject({ state: "needs_owner", next_step: expect.stringContaining("does not restart it") });
  // Another independent summary of the same kind replaces nothing (ADR 0039 §3); the one that sets it up again does.
  await daily("active", "2 hours");
  expect(await digestOf(old)).toMatchObject({ state: "needs_owner" });
  await daily("active", "1 hour", old);
  expect(await digestOf(old)).toMatchObject({ state: "ended", next_step: expect.stringContaining("replaced") });
});

it("accepts an owner-only schedule card using the registered PhD reminders commands", async () => {
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, owner, {}));
  expect((await action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project })).statusCode).toBe(200);

  const { run } = await roomTurn(owner, [owner, peer], ["schedule.request_own"]);
  const drafted = await viaGateway(run, "schedule.request_own", {
    action: "set_status", kind: "phd_reminders", status: "paused", request_text: "Pause my PhD reminders",
  });
  const requestId = (drafted as { body?: { data?: { request_id: string } } }).body?.data?.request_id;
  expect(requestId, JSON.stringify(drafted)).toBeTruthy();

  const chosen = await action("schedule.request.choose", { proposal_id: requestId, category: "phd_reminders", id: project });
  expect(chosen.statusCode, chosen.body).toBe(200);
  const accepted = await app.inject({
    method: "POST", url: `/api/v1/proposals/${requestId}/accept`,
    headers: { "idempotency-key": randomUUID() },
    payload: { expected_revision: chosen.json().data.card_revision },
  });
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect((await list(await privateTurn(owner), { categories: ["phd_reminders"] })).items)
    .toEqual([expect.objectContaining({ id: project, state: "off", last_error_code: null })]);
});

it("Source collection, processing rules and PhD searches are listed only while their creator still reads them; reminders are off when the package is not enabled; all twelve kinds answer", async () => {
  // The peer's Project Source with a scheduled channel and a processing rule, and personal ones beside them.
  const projectSource = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: peer, readers: [owner], name: "Project feed" });
  await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [projectSource, project]);
  const personalSource = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: peer, name: "Personal feed" });
  const channel = async (source: string, name: string) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,'feed','active','daily',now(),now())`, [id, space, source, peer, name]);
    return id;
  };
  const { agent } = await home(peer);
  const rule = async (channelId: string, name: string, projectId: string | null) => db.pool.query(
    `INSERT INTO source_post_processing_rules (id,space_id,source_channel_id,agent_id,name,created_by_user_id,responsible_user_id,project_id,status,trigger_type,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$6,$7,'active','items_materialized',now(),now())`, [randomUUID(), space, channelId, agent, name, peer, projectId]);
  const projectChannel = await channel(projectSource, "PROJECT-CHANNEL-NAME");
  const personalChannel = await channel(personalSource, "Personal channel");
  await rule(projectChannel, "PROJECT-RULE-NAME", project);
  await rule(personalChannel, "Personal rule", null);
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'phd_opportunity_search',$2,'space',$3,$3,$4,'active',now()+interval '1 day','{}',$5::jsonb,now(),now())`,
    [randomUUID(), JSON.stringify([project, peer]), space, peer, JSON.stringify({ project_id: project, frequency: "weekly", timezone: "UTC", criteria: {}, revision: randomUUID() })]);
  const peerTurn = await privateTurn(peer, [], false);
  const kinds: MonitoringCategory[] = ["source_channel", "source_processing_rule", "phd_opportunity_search"];
  const before = await list(peerTurn, { categories: kinds });
  expect(before.counts).toEqual({ source_channel: 2, source_processing_rule: 2, phd_opportunity_search: 1 });
  expect(JSON.stringify(before)).toContain("PROJECT-CHANNEL-NAME");

  // The peer leaves the Project: its Source's channel, its rule and its search are neither listed nor counted, and no name leaks.
  await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  const after = await list(peerTurn, { categories: kinds });
  expect(after.counts).toEqual({ source_channel: 1, source_processing_rule: 1, phd_opportunity_search: 0 });
  expect(after.truncated).toEqual([]);
  expect(JSON.stringify(after)).not.toMatch(/PROJECT-CHANNEL-NAME|PROJECT-RULE-NAME/);
  // Its personal Source archived: that channel and its rule go too.
  await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [personalSource]);
  expect((await list(peerTurn, { categories: kinds })).counts).toEqual({ source_channel: 0, source_processing_rule: 0, phd_opportunity_search: 0 });

  // Every kind, seeded for the owner, answers in their own private turn.
  await connect();
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, owner, {}));
  expect((await action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project })).statusCode).toBe(200);
  const { agent: ownerAgent, session } = await home(owner);
  const ownSource = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, name: "Own feed" });
  const ownChannel = randomUUID();
  await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Own channel','feed','active','daily',now(),now())`, [ownChannel, space, ownSource, owner]);
  await db.pool.query(`INSERT INTO source_post_processing_rules (id,space_id,source_channel_id,agent_id,name,created_by_user_id,responsible_user_id,status,trigger_type,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Own rule',$5,$5,'active','items_materialized',now(),now())`, [randomUUID(), space, ownChannel, ownerAgent, owner]);
  const mailbox = (await db.pool.query(`SELECT id FROM gmail_connections WHERE owner_user_id=$1`, [owner])).rows[0].id;
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [randomUUID(), space, owner, mailbox]);
  await db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'rule','active',now(),now(),now())`, [randomUUID(), space, owner, mailbox, project, session, ownerAgent, randomUUID()]);
  await applicationRule(owner, mailbox);
  await db.pool.query(`INSERT INTO automations (id,space_id,owner_user_id,agent_id,project_id,name,trigger_type,status,config_json,created_at,updated_at)
    VALUES ($1,$2,$3,$4,NULL,'Morning brief','schedule','active','{"target_type":"agent","cron":"0 9 * * *","timezone":"UTC"}'::jsonb,now(),now())`, [randomUUID(), space, owner, ownerAgent]);
  await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,intent_json,budget_json,status,created_at,updated_at)
    VALUES ($1,$2,$3,NULL,'{}'::jsonb,'{"interval_seconds":3600}'::jsonb,'running',now(),now())`, [randomUUID(), space, owner]);
  const version = randomUUID(), monitoring = randomUUID();
  await db.pool.query(`INSERT INTO project_information_monitorings (id,space_id,project_id,paused,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,1,$4,now(),now())`, [monitoring, space, project, owner]);
  await db.pool.query(`INSERT INTO project_information_monitoring_versions (id,space_id,project_id,monitoring_id,version,config_json,config_hash,source_channel_id,created_by_user_id,created_at)
    VALUES ($1,$2,$3,$6,1,'{"schedule":{"cron":"0 7 * * *"}}'::jsonb,repeat('b',64),$4,$5,now())`, [version, space, project, ownChannel, owner, monitoring]);
  await db.pool.query(`UPDATE project_information_monitorings SET active_version_id=$2 WHERE id=$1`, [monitoring, version]);
  await new PgDailyReportSettingsRepository(db.pool).getOrCreate(space, owner);
  const search = randomUUID();
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'phd_opportunity_search',$2,'space',$3,$3,$4,'active',now()+interval '1 day','{}',$5::jsonb,now(),now())`,
    [search, JSON.stringify([project, owner]), space, owner, JSON.stringify({ project_id: project, frequency: "weekly", timezone: "UTC", criteria: {}, revision: randomUUID() })]);
  const ownTurn = await privateTurn(owner);
  const all = await everything(ownTurn, [...MONITORING_CATEGORIES]);
  expect(all.first).toMatchObject({ withheld: [], unavailable: [] });
  expect(new Set(all.items.map((entry) => entry.category))).toEqual(new Set(MONITORING_CATEGORIES));
  const reminders = () => list(ownTurn, { categories: ["phd_reminders"] });
  expect((await reminders()).items).toEqual([expect.objectContaining({ id: project, state: "active" })]);

  const searches = () => list(ownTurn, { categories: ["phd_opportunity_search"] });
  // Each search is its own item under its own id (a person may keep several in one Project, ADR 0039 §3).
  expect((await searches()).items).toEqual([expect.objectContaining({ id: search, state: "active", delivery: "scheduled" })]);

  // The package is no longer enabled for the person now (its install no longer matches what this server runs): off, never active.
  await db.pool.query(`UPDATE plugin_installs SET lifecycle_state='upgrading' WHERE plugin_id='phd_application'`);
  expect((await reminders()).items).toEqual([expect.objectContaining({ id: project, state: "off", delivery: "manual", last_error_code: "phd_application_not_enabled" })]);
  expect((await searches()).items).toEqual([expect.objectContaining({ id: search, state: "off", delivery: "manual", next_run_at: null, last_error_code: "phd_application_not_enabled" })]);
});

// ------------------------------------------------------------------- Shared or private: what the conversation is

/** A turn of `user` in the Project's mainline, which every Project reader reads (and whoever reads the Project later). */
async function mainlineTurn(user: string, tools: string[] = []) {
  const room = (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline`, [project])).rows[0]!.id;
  const session = randomUUID(), id = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  await seedRun(db.pool, { id, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='selected_users',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$5::jsonb WHERE id=$1`,
    [id, user, project, session, JSON.stringify({ tool_grants: tools.map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: false })) })]);
  return id;
}
const INBOX_MONITOR = { purpose: "Every new inbox mail", label_any: ["INBOX"] } as never;

it("a Room or the mainline is shared however few read it: both status tools and the unified list name nothing of the person's own, and offer their own panel instead", async () => {
  const mine = await connect();
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [randomUUID(), space, owner, mine]);
  // The owner is the only reader of each: a Room whose roster is them alone, and the mainline once the peer left the Project.
  const room = await roomTurn(owner, [owner]);
  await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  const mainline = await mainlineTurn(owner);
  for (const run of [room.run, mainline]) {
    const listed = await listMonitoringStatus(db.pool, config, run, space, {});
    MonitoringStatusListOutputSchema.parse(listed);
    // Shared: the person's own kinds are withheld (never said to be empty) and their owner-only panel is offered in place.
    expect(listed.modelResult).toMatchObject({ ok: true, audience: "project_shared" });
    expect((listed.modelResult as any).withheld).toEqual(expect.arrayContaining(["gmail_mailbox", "gmail_monitor", "gmail_digest"]));
    expect(listed.summary).toMatchObject({ ok: true, owner_view: true });
    const gmail = await gmailMonitoringStatus(db.pool, config, run, space);
    GmailMonitoringStatusOutputSchema.parse(gmail);
    expect((gmail.modelResult as any).mailboxes).toBeUndefined();
    expect(gmail.summary).toMatchObject({ ok: true, owner_view: true });
    // What a later reader of the history would find names no mailbox, monitor or rule.
    for (const answer of [listed, gmail]) {
      expect(JSON.stringify(answer)).not.toContain("owner@gmail.example");
      expect(JSON.stringify(answer)).not.toContain(mine);
    }
  }
  // The same person's own private conversation of the Project is theirs alone: everything is named there.
  const own = await privateTurn(owner);
  expect(await list(own, { categories: ["gmail_mailbox", "gmail_monitor"] })).toMatchObject({ audience: "private", withheld: [] });
  expect((await status(own)).mailboxes).toEqual([expect.objectContaining({ mailbox_email: "owner@gmail.example" })]);
  // Later readers join: the peer is back in the Project (so in the mainline) and on the Room's roster. A new turn is shared
  // with them as it was before, and the earlier answers held nothing of the owner's.
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
    [randomUUID(), space, project, peer]);
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
    SELECT $1,space_id,room_id,$2,'member','active',now(),now() FROM sessions WHERE id=$3`, [randomUUID(), peer, room.session]);
  expect(await list(await mainlineTurn(owner))).toMatchObject({ audience: "project_shared" });
});

it("falls back to an owner-only answer only in the person's own active private chat outside any Project: never a Run without one, an ended one, a Project conversation it lost or one whose Run names no Project", async () => {
  const mine = await connect();
  // The member's own mailbox, and a private conversation of the Project they are about to lose.
  as(peer);
  const theirs = await connect("2009", "peer@gmail.example");
  const lost = await privateTurn(peer);
  as(owner);
  /** A turn of the owner in their own chat outside any Project; `shape` breaks one property of it. */
  const outside = async (shape: "chat" | "no_conversation" | "ended" | "project_conversation") => {
    const run = await privateTurn(owner, [], shape === "project_conversation");
    if (shape === "no_conversation") await db.pool.query(`UPDATE runs SET session_id=NULL WHERE id=$1`, [run]);
    if (shape === "ended") await db.pool.query(`UPDATE sessions SET status='archived' WHERE id=(SELECT session_id FROM runs WHERE id=$1)`, [run]);
    // The Run names no Project while its conversation is one of the Project's.
    if (shape === "project_conversation") await db.pool.query(`UPDATE runs SET project_id=NULL WHERE id=$1`, [run]);
    return run;
  };
  const leaks = (answer: unknown) => JSON.stringify(answer).includes("owner@gmail.example") || JSON.stringify(answer).includes(mine);
  for (const shape of ["no_conversation", "ended", "project_conversation"] as const) {
    const run = await outside(shape);
    const gmail = await gmailMonitoringStatus(db.pool, config, run, space);
    expect(gmail.modelResult, shape).toMatchObject({ ok: false, error: "gmail_monitoring_own_turn_required" });
    const drafted = await proposeGmailMonitor(db.pool, run, space, INBOX_MONITOR, randomUUID());
    expect(drafted.modelResult, shape).toMatchObject({ ok: false, error: "gmail_monitor_owner_turn_required" });
    const listed = await listMonitoringStatus(db.pool, config, run, space, { categories: ["gmail_mailbox", "gmail_monitor"] });
    expect(leaks(listed), shape).toBe(false);
    if (listed.modelResult.ok) expect(listed.modelResult.items, shape).toEqual([]);
  }
  // The member loses the Project: their private conversation of it is no longer theirs to be answered in, not even as private.
  await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  expect((await gmailMonitoringStatus(db.pool, config, lost, space)).modelResult).toMatchObject({ ok: false, error: "gmail_monitoring_own_turn_required" });
  const refused = await proposeGmailMonitor(db.pool, lost, space, INBOX_MONITOR, randomUUID());
  expect(refused.modelResult).toMatchObject({ ok: false, error: "gmail_monitor_owner_turn_required" });
  expect(JSON.stringify(refused)).not.toContain("peer@gmail.example");
  expect(JSON.stringify(await listMonitoringStatus(db.pool, config, lost, space, {}))).not.toContain(theirs);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='gmail_monitor_create'`)).rows[0].n).toBe(0);

  // Their own active private chat outside any Project is the one fallback: named to them, and a card is drafted there.
  const chat = await outside("chat");
  expect((await status(chat)).mailboxes).toEqual([expect.objectContaining({ mailbox_email: "owner@gmail.example" })]);
  expect(await list(chat, { categories: ["gmail_mailbox"] })).toMatchObject({ audience: "private", items: [expect.objectContaining({ id: mine })] });
  expect((await proposeGmailMonitor(db.pool, chat, space, INBOX_MONITOR, randomUUID())).modelResult).toMatchObject({ ok: true, status: "pending" });
});
