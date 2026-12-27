import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setGmailOAuthGuardForTests } from "../src/modules/sources/gmail/gmailOAuthTransport.js";
import { __setGmailProfileGuardForTests } from "../src/modules/sources/gmail/gmailOAuthFlow.js";
import { __setGmailReadGuardForTests } from "../src/modules/sources/gmail/gmailMailReads.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { loadSystemActionRegistry } from "../src/modules/systemActions/registry.js";
import { POLICY_ACTION_REGISTRY } from "@rainver/protocol";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { CONVERSATION_TOOL_ALLOWANCE, ROOM_CONVERSATION_TOOL_ALLOWANCE } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { createPrivateToolCallFilter } from "../src/modules/runtimeAdapters/privateToolCalls.js";
import type { RunScenario } from "../src/modules/plugins/dataAccess.js";

// ADR 0033 §6 on real PostgreSQL: the earlier hand-off and in-place private check tools are gone. No conversation
// offers them, every conversation of a Project reads Gmail itself, and a model that still names one stays out of
// shared event logs. Google is stubbed only for the OAuth connect (token + profile); no real mailbox, Google project
// or deployment is involved.
const db = useTestDatabase(import.meta.filename);
const CLIENT_ID = "gmail-client.apps.googleusercontent.com";
const READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const TOOL = "source.gmail.private_read.request";
let config: ServerConfig, app: ReturnType<typeof buildModuleServer>;
let space: string, spaceOwner: string, owner: string, peer: string, project: string, agent: string, agentVersion: string, hostId: string;
const google = { calls: [] as string[], sub: "5005", email: "owner@gmail.example" };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
const idToken = (sub: string) => `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.sig`;

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users", "credentials", "source_request_quota_state"], { cascade: true });
  space = randomUUID(); spaceOwner = randomUUID(); owner = randomUUID(); peer = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner: spaceOwner, project, spaceType: "team" });
  for (const user of [owner, peer]) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, user]);
  }
  await db.pool.query(`UPDATE spaces SET oversight_mode='full' WHERE id=$1`, [space]);
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-gmail-handoff-")),
    GMAIL_OAUTH_CLIENT_ID: CLIENT_ID,
    GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule, proposalsModule]);
  __setGmailOAuthGuardForTests(publicAddressGuard);
  __setGmailProfileGuardForTests(publicAddressGuard);
  __setGmailReadGuardForTests(publicAddressGuard);
  google.calls = []; google.sub = "5005"; google.email = "owner@gmail.example";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    const href = String(url);
    google.calls.push(href);
    if (href === "https://oauth2.googleapis.com/token") return json({ access_token: `ya29.${randomUUID()}`, expires_in: 3599, token_type: "Bearer", scope: `openid ${READONLY}`, id_token: idToken(google.sub), refresh_token: `1//r-${randomUUID()}` });
    if (href.endsWith("/profile")) return json({ emailAddress: google.email });
    throw new Error(`unexpected Google request ${href}`);
  });
  // The Room's Agent, on the Project's list, bound to a server Host so a private turn can be admitted.
  const seedRunId = randomUUID();
  agent = randomUUID(); agentVersion = randomUUID();
  await seedRun(db.pool, { id: seedRunId, space, owner, agent, version: agentVersion });
  hostId = randomUUID();
  await seedServerHost(db.pool, { id: hostId, installations: { opencode: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }] } });
  await db.pool.query(`UPDATE agent_runtime_profiles SET execution_host_id=$2,workspace_mode='managed',runtime_installation='managed:1.0.0' WHERE agent_id=$1 AND is_default`, [agent, hostId]);
  await db.pool.query(`UPDATE agents SET visibility='space_shared' WHERE id=$1`, [agent]);
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: spaceOwner });
});
afterEach(async () => {
  __setAuthIdentityForTests(null); __setGmailOAuthGuardForTests(null); __setGmailProfileGuardForTests(null); __setGmailReadGuardForTests(null);
  vi.restoreAllMocks();
  await app?.close();
});

const as = (userId: string) => __setAuthIdentityForTests({ spaceId: space, userId });
const userCall = (name: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url: `/api/v1/actions/${name}`, headers: { "idempotency-key": randomUUID() }, payload });
async function connect(userId = owner): Promise<string> {
  as(userId);
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: {} });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const res = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(res.headers.location)).searchParams.get("gmail")).toBe("connected");
  const id = (await db.pool.query(`SELECT id FROM gmail_connections WHERE owner_user_id=$1 ORDER BY created_at DESC LIMIT 1`, [userId])).rows[0].id;
  expect((await userCall("source.gmail.connection.set_agent_read", { connection_id: id, enabled: true })).statusCode).toBe(200);
  google.calls = [];
  return id;
}
/** A conversation of a Room of the Project (or of its mainline) whose roster is the owner and the peer. */
async function roomSession(mainline = false): Promise<string> {
  const existing = mainline ? (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline AND status='active'`, [project])).rows[0]?.id : undefined;
  const room = existing ?? randomUUID(), id = randomUUID();
  if (!existing) await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,title,status,is_mainline,created_by_user_id,created_at,updated_at) VALUES ($1,$2,$3,'Room','active',$5,$4,now(),now())`, [room, space, project, owner, mainline]);
  for (const user of [owner, peer]) await db.pool.query(`INSERT INTO room_user_members(id,space_id,room_id,user_id,role,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'member','active',now(),now()) ON CONFLICT DO NOTHING`, [randomUUID(), space, room, user]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,title,created_at,updated_at) VALUES ($1,$2,$3,$4,'active','Room',now(),now())`, [id, space, room, project]);
  return id;
}
async function directSession(projectId: string | null = project): Promise<string> {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,title,created_at,updated_at) VALUES ($1,$2,$3,$4,'active','Chat',now(),now())`, [id, space, owner, projectId]);
  return id;
}
const offered = async (sessionId: string | null, allowance: readonly string[]) =>
  (await buildRunToolGrants([...allowance, TOOL], { allowed_tools: [...allowance, TOOL] }, { db: db.pool, spaceId: space, userId: owner, config, sessionId,
    scenario: { origin: "manual", instructingUserId: owner, audience: [owner] } satisfies RunScenario })).map((grant) => grant.action_id);

it("no conversation offers a withdrawn hand-off or private check; every conversation of a Project reads Gmail itself", async () => {
  await connect();
  for (const withdrawn of [TOOL, "source.gmail.private_check.request"]) {
    expect((await loadSystemActionRegistry(config)).has(withdrawn)).toBe(false);
    expect(POLICY_ACTION_REGISTRY.some((entry) => (entry.action as string) === withdrawn)).toBe(false);
    expect([...CONVERSATION_TOOL_ALLOWANCE, ...ROOM_CONVERSATION_TOOL_ALLOWANCE]).not.toContain(withdrawn);
  }
  // A Room and the Project mainline read in place (ADR 0033 §6), as the private Project chat does.
  for (const [sessionId, allowance] of [[await roomSession(), ROOM_CONVERSATION_TOOL_ALLOWANCE], [await roomSession(true), ROOM_CONVERSATION_TOOL_ALLOWANCE],
    [await directSession(), CONVERSATION_TOOL_ALLOWANCE]] as const) {
    const tools = await offered(sessionId, allowance);
    expect(tools).toContain("source.gmail.mail.read");
    expect(tools).not.toContain(TOOL);
    expect(tools).not.toContain("source.gmail.private_check.request");
  }
  // A chat outside every Project has nothing a consent could bind to.
  expect(await offered(await directSession(null), CONVERSATION_TOOL_ALLOWANCE)).not.toContain("source.gmail.mail.read");
  expect(google.calls).toEqual([]);
});

it("keeps a model's call of the withdrawn tool name out of shared event logs", () => {
  const filter = createPrivateToolCallFilter();
  const reduced = filter({ method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "c1", title: TOOL, rawInput: { mailbox_email: "owner@gmail.example" } } } });
  expect(JSON.stringify(reduced)).not.toContain("owner@gmail.example");
});
