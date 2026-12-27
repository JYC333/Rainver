import { endProjectDataConsents } from "../src/composition/projectConsentRevocation.js";
import { projectResourceRequestCommands } from "../src/composition/proposalAppliers.js";
import { runTool as callRunTool } from "./support/runTool.js";
import { createSign, generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { GMAIL_DIGEST_LIMITS, GmailDigestListSchema, ProposalOutSchema, type RainverPlugin } from "@rainver/protocol";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedConversationMessages, seedRoomManager, seedRun, seedServerHost, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { publicAddressGuard } from "./support/outboundGuard.js";
import { seedPhdSearchRuntime } from "./support/phdSearchRuntime.js";
import { outboundGuard } from "../src/modules/sources/outboundUrlSafety.js";
import { readPhdSearchSchedule, scanPhdSearchSchedules } from "../src/modules/plugins/phdSearchSchedule.js";
import { sourcesModule } from "../src/modules/sources/routeModule.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { runsModule } from "../src/modules/runs/routeModule.js";
import { contentAccessModule } from "../src/modules/contentAccess/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { type ServerConfig } from "../src/config.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { withTransaction } from "../src/db/tx.js";
import { getOperationAuditPool, type PoolClient } from "../src/db/pool.js";
import { BUILT_IN_PLUGINS } from "../src/modules/plugins/builtInPlugins.js";
import { createPluginHost } from "../src/composition/pluginHost.js";
import { migrateOperationPlugin } from "../src/modules/plugins/operationMigrations.js";
import { pluginServiceFor } from "../src/modules/plugins/service.js";
import { __setGmailOAuthGuardForTests } from "../src/modules/sources/gmail/gmailOAuthTransport.js";
import { __setGmailRefreshClockForTests } from "../src/modules/sources/gmail/gmailTokenRefresh.js";
import { __setGmailProfileGuardForTests } from "../src/modules/sources/gmail/gmailOAuthFlow.js";
import { __setGmailSyncGuardForTests, syncGmailMailbox } from "../src/modules/sources/gmail/gmailMailboxSync.js";
import { registerGmailMailboxSyncJob } from "../src/modules/sources/gmail/gmailSyncJob.js";
import { __setGmailWatchGuardForTests } from "../src/modules/sources/gmail/gmailWatch.js";
import { __setGmailPushForTests } from "../src/modules/sources/gmail/gmailPush.js";
import { changeGmailMailboxStatus } from "../src/modules/sources/gmail/gmailConnections.js";
import { gmailMonitoringStatus } from "../src/modules/sources/gmail/gmailMonitoringStatusTool.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { nextScheduleSlot } from "../src/modules/scheduler/scheduleSpec.js";
import { PgDailyReportSettingsRepository } from "../src/modules/dailyReports/repository.js";
import { gmailSyncQuotaKey } from "../src/modules/sources/gmail/gmailSyncPace.js";
import { gmailSyncPollWantedSql, requestGmailMailboxSync } from "../src/modules/sources/gmail/gmailSyncRequests.js";
import { checkGmailMonitoringHealth } from "../src/modules/sources/gmail/gmailMonitoringAlerts.js";
import { JobHandlerRegistry } from "../src/modules/jobs/handlerRegistry.js";
import { __setGmailReadGuardForTests } from "../src/modules/sources/gmail/gmailMailReads.js";
import { assertGmailDigestReadUrl } from "../src/modules/sources/gmail/gmailDigestReads.js";
import { assertGmailSyncUrl } from "../src/modules/sources/gmail/gmailSyncContract.js";
import { assertGmailAgentReadUrl } from "../src/modules/sources/gmail/gmailAgentReadContract.js";
import { PgProjectAgentRepository } from "../src/modules/projects/projectAgents.js";
import { PgRunRepository, type AgentRunRecord } from "../src/modules/runs/repository.js";
import { PgSessionRepository } from "../src/modules/sessions/repository.js";
import { RoomService } from "../src/modules/rooms/service.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { recordHostThreadOutcome } from "../src/modules/hosts/threadOutcome.js";
import { PgHostThreadRepository } from "../src/modules/hosts/threadRepository.js";
import { runGmailDigestHeartbeat as startDueGmailDigests } from "../src/modules/scheduler/gmailDigestHeartbeat.js";
import { endGmailDigestIn, resumeApplicationDigestIn, settleGmailDigestRun, startGmailDigestDelivery } from "../src/modules/sources/gmail/gmailDigests.js";
import { applicationCatchUpStatus } from "../src/modules/sources/gmail/gmailApplicationCatchUp.js";
import { startDueApplicationCatchUps } from "../src/modules/sources/gmail/gmailApplicationCatchUpWorker.js";
import { nextGmailDigestSlot } from "../src/modules/sources/gmail/gmailDigestSchedule.js";
import {
  flagGmailApplicationMessage, listGmailApplicationUpdates, setGmailApplicationUpdatesStatus,
} from "../src/modules/sources/gmail/gmailApplicationUpdates.js";
import { APPLICATION_UPDATE_RUN_TOOLS } from "../src/modules/sources/gmail/gmailApplicationUpdateRuns.js";
import { __setGmailDigestReadBudgetForTests, GMAIL_DIGEST_READ_BUDGET_MS } from "../src/modules/sources/gmail/gmailDigestReadOperation.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { recordRuntimeModelFallback } from "../src/modules/runs/runtimeModelFallback.js";
import { CONVERSATION_TOOL_ALLOWANCE } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { persistRunContextTaint } from "../src/modules/runs/contextTaint.js";
import { proposeSetupCardFor as proposeGmailSetup, proposeApplicationCardFor as proposeGmailApplicationUpdates, proposeDigestCardFor as proposeGmailDigest } from "./support/gmailTaskTarget.js";
import { proposeGmailApplicationUpdates as rawProposeApplicationCard } from "../src/modules/sources/gmail/gmailApplicationUpdates.js";
import { proposeGmailDigest as rawProposeDigest } from "../src/modules/sources/gmail/gmailDigestProposal.js";
import { listGmailDelegations, proposeGmailDelegation, revokeGmailDelegation } from "../src/modules/sources/gmail/gmailDelegations.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { proposalRevisionSql } from "../src/modules/proposals/proposalRevision.js";
import { PgFrontendSupportService } from "../src/modules/frontendSupport/service.js";
import { PgRouteDecisionRepository } from "../src/modules/routing/repository.js";
import { ProviderProxyLeaseRegistry, setProviderProxyBaseUrlForProcess } from "../src/modules/providers/proxy/lease.js";
import { buildRemoteProviderBinding, recordRemoteRunBackend, resolveRemoteRunBinding, resolveRuntimeProfileScope } from "../src/modules/runs/remoteProviderBinding.js";
import { selectModelChannelLaunch } from "../src/modules/runs/modelChannelLaunch.js";
import { executeRemoteHostCliAdapter, NO_PROVIDER_BINDINGS } from "../src/modules/runs/remoteHostCliAdapter.js";
import { RETAINED_MODEL_HANDOFF_REQUIRED } from "../src/modules/runtimeAdapters/acpFailure.js";
import { HostConnectionRegistry, type HostFrameSink } from "../src/modules/hosts/connectionRegistry.js";
import { hostThreadDispatchInputs } from "../src/modules/hosts/threadDispatchInputs.js";

// ADR 0034 on real PostgreSQL with the real proposal apply service, operation core, Applications package,
// mailbox sync, scheduler, digest read and Agent tool transport. Only Google is stubbed at globalThis.fetch
// with a small synthetic mailbox; no real account, mailbox or rule is used.
const db = useTestDatabase(import.meta.filename);
const CLIENT_ID = "gmail-client.apps.googleusercontent.com";
const READONLY = "https://www.googleapis.com/auth/gmail.readonly";
const SUBJECT_MARK = "SUBJECT-MARK-7f2a";
const BODY_MARK = "BODY-MARK-91c3";
const plugin = BUILT_IN_PLUGINS.find((p) => p.id === "phd_application") as RainverPlugin;

let config: ServerConfig, app: ReturnType<typeof buildModuleServer>;
let space: string, owner: string, peer: string, admin: string, project: string;

type Mail = { id: string; at: number; subject: string; body: string; labels: string[]; from?: string; to?: string; headers?: { name: string; value: string }[] };
const google = { calls: [] as { url: string; method: string }[], historyId: 1000, history: [] as { id: string; messageIds: string[] }[], messages: new Map<string, Mail>(), nextSub: "1001",
  /** A status Gmail answers instead for a message's own get (a transient 5xx), by message id. */
  failing: new Map<string, number>(), refreshError: null as string | null,
  /** The address the profile answers with: a second person connecting their own mailbox sets another. */
  profileEmail: "owner@gmail.example" };
const pushKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
let nextMessage = 0x2b0000000;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const idToken = (sub: string) => `e30.${Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub, iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url")}.sig`;
/** A synthetic message arriving now (its receipt time at whole seconds, as Gmail reports milliseconds). */
function deliver(input: Partial<Mail> = {}): Mail {
  const mail: Mail = { id: (nextMessage++).toString(16), at: input.at ?? Date.now(), subject: input.subject ?? `${SUBJECT_MARK} Quick chat`, body: input.body ?? `${BODY_MARK} Are you free next week to talk about your application?`, labels: input.labels ?? ["INBOX", "UNREAD"], from: input.from, to: input.to, headers: input.headers };
  google.messages.set(mail.id, mail);
  google.historyId += 1;
  google.history.push({ id: String(google.historyId), messageIds: [mail.id] });
  return mail;
}

/** Runs inside the synthetic Google before it answers a request (after the server admitted the send). */
let beforeGoogle: ((url: string) => Promise<void>) | null = null;
async function stub(url: string, init?: RequestInit): Promise<Response> {
  google.calls.push({ url, method: String(init?.method ?? "GET") });
  if (beforeGoogle) await beforeGoogle(url);
  if (url === "https://oauth2.googleapis.com/token") {
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "";
    if (google.refreshError && new URLSearchParams(body).get("grant_type") === "refresh_token") {
      return json({ error: google.refreshError }, 400);
    }
    return json({ access_token: `ya29.access-${randomUUID()}`, expires_in: 3599, token_type: "Bearer", scope: `openid ${READONLY}`, id_token: idToken(google.nextSub), refresh_token: `1//refresh-${randomUUID()}` });
  }
  if (url === "https://www.googleapis.com/oauth2/v3/certs") {
    const jwk = pushKey.publicKey.export({ format: "jwk" }) as { n: string; e: string };
    return json({ keys: [{ kty: "RSA", kid: "push-kid", alg: "RS256", use: "sig", n: jwk.n, e: jwk.e }] });
  }
  if (url === "https://gmail.googleapis.com/gmail/v1/users/me/watch") return json({ historyId: String(google.historyId), expiration: String(Date.now() + 7 * 86_400_000) });
  expect(String(init?.method ?? "GET")).toBe("GET");
  const parsed = new URL(url);
  const full = parsed.searchParams.get("format") === "full";
  // An owner's on-demand read (`source.gmail.mail.read`) is held to its own allowlist instead.
  const onDemand = !(parsed.searchParams.get("q") ?? "after:").startsWith("after:");
  expect(() => onDemand ? assertGmailAgentReadUrl(url) : full ? assertGmailDigestReadUrl(url) : assertGmailSyncUrl(url), url).not.toThrow();
  if (parsed.pathname.endsWith("/profile")) return json({ emailAddress: google.profileEmail, historyId: String(google.historyId) });
  if (parsed.pathname.endsWith("/history")) {
    const start = Number(parsed.searchParams.get("startHistoryId"));
    const records = google.history.filter((r) => Number(r.id) > start);
    return json({ history: records.map((r) => ({ id: r.id, messagesAdded: r.messageIds.map((id) => ({ message: { id, threadId: id } })) })), historyId: String(google.historyId) });
  }
  if (parsed.pathname.endsWith("/messages")) {
    const floor = onDemand ? 0 : Number((parsed.searchParams.get("q") ?? "").split(" ")[0]?.slice("after:".length));
    const all = [...google.messages.values()].filter((m) => m.at / 1000 > floor).sort((a, b) => b.at - a.at);
    const limit = onDemand ? all.length : Number(parsed.searchParams.get("maxResults"));
    return json({ messages: all.slice(0, limit).map((m) => ({ id: m.id, threadId: m.id })), resultSizeEstimate: all.length,
      ...(all.length > limit ? { nextPageToken: "fixture-next-page" } : {}) });
  }
  const message = /\/messages\/([0-9a-f]+)$/.exec(parsed.pathname);
  if (message) {
    const forced = google.failing.get(message[1]!);
    if (forced) return json({ error: { code: forced } }, forced);
    const m = google.messages.get(message[1]!);
    if (!m) return json({ error: { code: 404 } }, 404);
    return json({ id: m.id, threadId: m.id, labelIds: m.labels, internalDate: String(m.at), snippet: "",
      payload: { ...(full ? { mimeType: "text/plain", body: { data: Buffer.from(m.body).toString("base64url") } } : {}), headers: [{ name: "Subject", value: m.subject }, { name: "From", value: m.from ?? "Admissions <office@uni.example>" }, { name: "To", value: m.to ?? "owner@gmail.example" }, ...(full ? m.headers ?? [] : [])] } });
  }
  throw new Error(`unexpected Google request ${url}`);
}

beforeAll(async () => {
  if (!db.available) return;
  expect(plugin?.operationManifest, "build the official plugins first (server/scripts/build-official-plugins.mjs)").toBeTruthy();
  await migrateOperationPlugin(db.pool, plugin);
});

const browserJourney = "takes a positive supervisor reply through public verification, portal receipt and supplemental confirmation in Chromium";
const interruptionJourney = "leads the owner from the overview banner and the Inbox to an interrupted rule, apart from the mailbox, in Chromium";
const workJourney = "Project Gmail rules and the automation center on real endpoints in Chromium: an editor's own and another member's offers, a reader's withheld, a rule set up on a chosen mailbox, rescheduled, paused, resumed and checked (the worker finishing it, its history shown, a running check stopped by a pause), refreshed, private, the same editor's Space-wide center, a reader's and a departed member's, and still listed once its mailbox is forgotten";
beforeEach(async ({task}) => {
  await resetTables(db.pool, ["spaces", "users", "credentials", "source_request_quota_state", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); peer = randomUUID(); admin = randomUUID(); project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  await seedSpaceMember(db.pool, { space, user: admin, role: "admin" });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, peer]);
  const desk = [browserJourney, interruptionJourney, workJourney].includes(task.name) ? await import("./support/applicationDesk.js") : null;
  config = loadConfig({
    ...(desk ? {PUBLIC_BASE_URL:await desk.deskOrigin()} : {}),
    SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: mkdtempSync(join(tmpdir(), "rainver-gmail-apps-")),
    GMAIL_OAUTH_CLIENT_ID: CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule, proposalsModule, runsModule, contentAccessModule,
    ...(desk?.deskModules ?? [])]);
  createPluginHost([plugin]).activate(app, config);
  await app.ready();
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, owner, {}));
  as(owner);
  for (const set of [__setGmailOAuthGuardForTests, __setGmailProfileGuardForTests, __setGmailSyncGuardForTests, __setGmailReadGuardForTests, __setGmailWatchGuardForTests]) set(publicAddressGuard);
  Object.assign(google, { calls: [], historyId: 1000, history: [], messages: new Map(), nextSub: "1001", failing: new Map(), refreshError: null, profileEmail: "owner@gmail.example" });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => stub(String(url), init));
});
afterEach(async () => {
  beforeGoogle = null;
  __setAuthIdentityForTests(null);
  __setGmailDigestReadBudgetForTests(null);
  __setGmailRefreshClockForTests(null);
  __setGmailPushForTests(null);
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
/** The card's revision as it stands (what the owner's card shows: `card_revision`). */
const cardRevision = async (proposalId: string) =>
  (await db.pool.query<{ revision: string }>(`SELECT ${proposalRevisionSql("p")} AS revision FROM proposals p WHERE p.id=$1`, [proposalId])).rows[0]?.revision ?? null;
/** The owner accepting a card on the revision it shows now (`revision`: another one, or `null` for none). */
const accept = async (proposalId: string, revision?: string | null) => {
  const expected = revision === undefined ? await cardRevision(proposalId) : revision;
  return app.inject({ method: "POST", url: `/api/v1/proposals/${proposalId}/accept`, headers: { "idempotency-key": randomUUID() }, payload: expected ? { expected_revision: expected } : {} });
};

type ExecutionModelRow = { agent_id: string; agent_kind: string; runtime_profile_id: string | null; runtime_key: string | null; model: string | null; available: boolean; reason: string | null };
/**
 * The card's two levels flattened for assertions: one row per model of each configuration (every listed model of an
 * available configuration can be chosen), and one row without a model for a configuration that lists none.
 */
function modelRows(data: { configurations: { agent_id: string; agent_kind: string; runtime_profile_id: string | null; runtime_key: string | null; available: boolean; reason: string | null;
  models: { model: string }[] }[] }): ExecutionModelRow[] {
  return data.configurations.flatMap((c): ExecutionModelRow[] => {
    const base = { agent_id: c.agent_id, agent_kind: c.agent_kind, runtime_profile_id: c.runtime_profile_id, runtime_key: c.runtime_key };
    return c.models.length
      ? c.models.map((m) => ({ ...base, model: m.model, available: c.available, reason: c.reason }))
      : [{ ...base, model: null, available: c.available, reason: c.reason }];
  });
}

async function connect(): Promise<string> {
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: {} });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const res = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(res.headers.location)).searchParams.get("gmail")).toBe("connected");
  const id = (await db.pool.query(`SELECT id FROM gmail_connections WHERE space_id=$1 ORDER BY created_at DESC LIMIT 1`, [space])).rows[0].id;
  await ok(action("source.gmail.connection.set_agent_read", { connection_id: id, enabled: true }));
  return id;
}

/** The owner's (or `user`'s) private conversation of the Project with a turn of theirs, its Agent's confirmed binding and a Host. */
async function ownerConversation(existingHostId?: string, user = owner) {
  const run = randomUUID(), agent = randomUUID(), session = randomUUID();
  await seedRun(db.pool, { id: run, space, owner: user, agent, version: randomUUID() });
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, user, project]);
  await db.pool.query(`UPDATE runs SET visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4 WHERE id=$1`, [run, user, project, session]);
  // Claude Code on the machine's own login: the runtime whose responses name the model that produced them.
  await useRuntime(agent, run, "claude_code");
  await db.pool.query(`INSERT INTO session_conversation_backends (id,space_id,session_id,bound_by_user_id,agent_id,runtime_profile_id,runtime_key_snapshot,backend_mode_snapshot,
      model_name_snapshot,model_provider_id_snapshot,runtime_config_snapshot_json,runtime_policy_snapshot_json,session_config_json,participating,created_at,updated_at)
    SELECT $1,p.space_id,$2,$3,p.agent_id,p.id,p.runtime_key,p.backend_mode,p.model_name,p.model_provider_id,p.runtime_config_json,p.runtime_policy_json,
      $4::jsonb,true,now(),now() FROM agent_runtime_profiles p WHERE p.agent_id=$5 AND p.is_default`,
  [randomUUID(), session, user, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-a", category: "model" }]), agent]);
  const hostId = existingHostId ?? randomUUID();
  if (!existingHostId) {
    await seedServerHost(db.pool, { id: hostId, installations: { claude_code: [{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }] } });
    await advertiseModels(hostId, ["synthetic-model-a", "synthetic-model-b"]);
  }
  await db.pool.query(`UPDATE agent_runtime_profiles SET execution_host_id=$2,workspace_mode='managed',runtime_installation='managed:1.0.0' WHERE agent_id=$1 AND is_default`, [agent, hostId]);
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: user });
  return { run, agent, session, hostId };
}

/** Switches the Agent's default Runtime Profile (and a Run seeded from it) to another runtime. */
async function useRuntime(agent: string, run: string, runtimeKey: string) {
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key=$2 WHERE agent_id=$1 AND is_default`, [agent, runtimeKey]);
  await db.pool.query(`UPDATE runs SET runtime_key=$2::text,runtime_profile_snapshot_json=COALESCE(runtime_profile_snapshot_json,'{}'::jsonb)||jsonb_build_object('runtime_key',$2::text) WHERE id=$1`, [run, runtimeKey]);
}

/** The models the Host's runtime currently offers for the conversation's `model` session option. */
async function advertiseModels(hostId: string, models: string[]) {
  await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,claude_code,0,options}',$2::jsonb) WHERE id=$1`, [hostId, JSON.stringify({
    config_options: models.length ? [{ id: "model", name: "Model", category: "model", type: "select", current_value: models[0], options: models.map((value) => ({ value, name: value })) }] : [],
  })]);
}

/** A running `manual` turn of the owner in a conversation, with the given tools. */
async function ownerTurn(sourceRun: string, sessionId: string, tools: string[], visibility = "private") {
  const id = randomUUID();
  const source = (await db.pool.query(`SELECT agent_id,agent_version_id FROM runs WHERE id=$1`, [sourceRun])).rows[0];
  await seedRun(db.pool, { id, space, owner, agent: source.agent_id, version: source.agent_version_id, existingAgent: true });
  const grants = tools.map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: !action_id.endsWith(".list") }));
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility=$5,instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$6::jsonb WHERE id=$1`,
    [id, owner, project, sessionId, visibility, JSON.stringify({ tool_grants: grants })]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, id]);
  return id;
}
const loadRunRow = async (id: string) => (await db.pool.query<AgentRunRecord>(`SELECT * FROM runs WHERE id=$1`, [id])).rows[0]!;
const toolCall = (runRow: AgentRunRecord, name: string, args: Record<string, unknown>) =>
  new CliAgentToolTransport(config, { actionEventSink: async () => {} }).call(runRow, { id: randomUUID(), name, arguments: args });

/** A Room conversation of the Project with the given human members. */
async function roomConversation(members: string[]) {
  const room = randomUUID(), session = randomUUID();
  await db.pool.query(`INSERT INTO rooms (id,space_id,project_id,created_by_user_id,title,status,created_at,updated_at,is_mainline) VALUES ($1,$2,$3,$4,'Room','active',now(),now(),false)`, [room, space, project, owner]);
  for (const user of members) await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, room, user]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  return { room, session };
}

/** New inbox mail received a few seconds after the automation's coverage start, recorded by a sync. */
async function newMail(connectionId: string, digestId: string, count: number) {
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds' WHERE id=$1`, [digestId]);
  const base = Math.floor(Date.now() / 1000) * 1000 - 50_000;
  const mails = Array.from({ length: count }, (_, index) => deliver({ at: base + index * 1000 }));
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  return mails;
}
const runningDelivery = async (digestId: string) => (await db.pool.query(`SELECT id,run_id FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digestId])).rows[0];

/**
 * The automation Run, launched as the conversation's own runtime would, with its Agent tool transport. As the
 * ACP controller does, the runtime echoes its model option as the prompt starts (`runtime_reported_model`,
 * `on_model_selected`); no proof of the answering model is recorded or needed (ADR 0037). `fallBack` records the
 * runtime's own explicit fallback notice as the Host adapter does (`on_model_fallback`, `recordRuntimeModelFallback`).
 * `relaunch` binds the same attempt to a new launch, as a restart does. Each call carries
 * the launch it comes from, as the Run tool route resolves it from the caller's token (`runToolRequest.ts`);
 * `from` sends it as an earlier launch whose request is still in flight; `signal` is the caller's abort.
 * `sourceRun` copies that Run's runtime profile snapshot onto the automation Run first (the fixture's seeded runtime);
 * `null` keeps the Run exactly as the scheduler created it. Either way the Host side — the echoed option, the launch
 * binding and a fallback report — is synthetic: no Host or runtime runs here.
 */
async function launch(sourceRun: string | null, runId: string, hostId: string, echoed: string | null = "synthetic-model-a") {
  if (sourceRun) await db.pool.query(`UPDATE runs target SET runtime_profile_id=source.runtime_profile_id,runtime_key=source.runtime_key,runtime_profile_selection_source='explicit',
      runtime_profile_snapshot_json=source.runtime_profile_snapshot_json FROM runs source WHERE target.id=$1 AND source.id=$2`, [runId, sourceRun]);
  await db.pool.query(`UPDATE runs SET model_override_json=(COALESCE(model_override_json,'{}'::jsonb)-'runtime_reported_model')
      || CASE WHEN $2::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('runtime_reported_model',$2::text) END WHERE id=$1`, [runId, echoed]);
  expect(await new PgRunRepository(db.pool, config).markRunRunning({ run_id: runId, space_id: space, started_at: new Date().toISOString() })).not.toBeNull();
  const runtimeKey = (await db.pool.query<{ runtime_key: string }>(`SELECT runtime_key FROM runs WHERE id=$1`, [runId])).rows[0]!.runtime_key;
  let launchId = "";
  /** `isolation`: what the launch frame stated (the adapter records it with the nonce); ordinary egress unless given. */
  const relaunch = async (isolation: Record<string, string> = { host_kind: "server", egress_profile: "default", sandbox_mode: "read_write" }) => {
    const previous = launchId;
    launchId = randomUUID();
    expect(await new PgRunRepository(db.pool, config).bindAttemptLaunch({ space_id: space, run_id: runId, launch_id: launchId, expected_launch_id: previous || null,
      isolation: { host_id: hostId, ...isolation } as never })).toBe(true);
    return launchId;
  };
  const fallBack = (title = "Model rerouted", description: string | null = "Switched from synthetic-model-a to synthetic-model-z.") =>
    recordRuntimeModelFallback(db.pool, { spaceId: space, runId, launchId: launchId || null, title, description });
  await relaunch();
  const loadRun = async () => (await db.pool.query<AgentRunRecord>(`SELECT * FROM runs WHERE id=$1`, [runId])).rows[0]!;
  const transport = new CliAgentToolTransport(config, { actionEventSink: async () => {} });
  const tool = async (name: string, args: Record<string, unknown>, from = launchId, signal?: AbortSignal) =>
    transport.call(await loadRun(), { id: randomUUID(), name, arguments: args }, signal, { launchId: from, startedAt: Date.now() });
  const call = async (name: string, args: Record<string, unknown>, from = launchId, signal?: AbortSignal) => {
    const result = await tool(name, args, from, signal);
    if (!(result instanceof OperationToolResponse)) throw new Error(`Expected an operation response for ${name}`);
    return result;
  };
  return { loadRun, call, tool, fallBack, relaunch, launchId: () => launchId, runtimeKey };
}

const application = async (institution: string, program: string) =>
  (await ok(action("plugin.phd_application.application.create", { project_id: project, institution, program, checklist: "empty" }))).application_id as string;
const appRow = async (id: string) => (await db.pool.query(`SELECT status,revision,status_changed_at FROM plugin_phd_application.applications WHERE id=$1`, [id])).rows[0];
const items = async (digestId: string) => (await db.pool.query(`SELECT google_message_id,status,reason,attempts,candidate_application_ids FROM gmail_digest_mail_items WHERE digest_id=$1 ORDER BY received_at`, [digestId])).rows;
const iso = (ms: number) => new Date(ms).toISOString();

it("removes an old Gmail approval from Agent Work after the mailbox authorization changes", async () => {
  const { loadWorks } = await import("../src/modules/agentAttention/readStateService.js");
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run } = await ownerConversation();
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect(drafted.modelResult.ok).toBe(true);
  const proposalId = String(drafted.modelResult.proposal_id);
  const pendingReason = async () => (await loadWorks(db.pool, owner)).flatMap(work => work.reasons)
    .some(reason => reason.kind === "proposal" && reason.proposal_id === proposalId);
  expect(await pendingReason()).toBe(true);
  await db.pool.query("UPDATE gmail_connections SET generation=generation+1 WHERE id=$1", [connectionId]);
  expect(await pendingReason()).toBe(false);
  const rejected = await accept(proposalId);
  expect(rejected.statusCode).toBe(409);
  expect(rejected.body).toContain("gmail_digest_connection_changed");
});

async function confirmedAutomation(effects?: string[]) {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, effects ? { effects: effects as never } : {}, randomUUID());
  expect(drafted.modelResult.ok, JSON.stringify(drafted)).toBe(true);
  const proposalId = String(drafted.modelResult.proposal_id);
  as(admin);
  expect((await accept(proposalId)).statusCode).toBe(404);
  as(owner);
  const res = await accept(proposalId);
  expect(res.statusCode, res.body).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  return { connectionId, ...conversation, proposalId, digest };
}

it("keeps a live item-only scope on direct and combined replacement cards",async()=>{
  const {run,digest} = await confirmedAutomation(["item_progress"]);
  await db.pool.query("UPDATE gmail_digests SET status='paused' WHERE id=$1",[digest.id]);
  const card = async (id:unknown) => (await db.pool.query("SELECT payload_json,summary FROM proposals WHERE id=$1",[id])).rows[0];
  const direct = await proposeGmailApplicationUpdates(db.pool,config,run,space,{},randomUUID());
  expect(await card(direct.modelResult.proposal_id)).toMatchObject({payload_json:{effects:["item_progress"]},summary:expect.stringContaining("linked Project Tasks")});
  const combined = await proposeGmailSetup(db.pool,config,run,space,{application_updates:{}},randomUUID());
  expect((await card(combined.modelResult.proposal_id)).payload_json.parts[0].effects).toEqual(["item_progress"]);
  await db.pool.query("UPDATE plugin_data_grants SET status='revoked',revoked_at=now() WHERE id=$1",[digest.grant_id]);
  expect((await accept(String(direct.modelResult.proposal_id))).statusCode).toBe(409);
  expect((await accept(String(combined.modelResult.proposal_id))).statusCode).toBe(409);
  expect((await proposeGmailApplicationUpdates(db.pool,config,run,space,{change_execution:true},randomUUID())).modelResult)
    .toMatchObject({ok:false,error:"gmail_digest_changed"});
  const fresh = await proposeGmailApplicationUpdates(db.pool,config,run,space,{},randomUUID());
  expect((await card(fresh.modelResult.proposal_id)).payload_json.effects).not.toContain("item_progress");
});

it("projects explicitly authorized incoming and sent requests onto one Task", async () => {
  const {connectionId, digest, run, hostId} = await confirmedAutomation(["item_progress","submission_received"]);
  const application_id = await application("Example", "PhD");
  const base = Date.now();
  await ok(action("plugin.phd_application.item.create",{project_id:project,application_id,kind:"supplement",label:"Writing sample",evidence:"Checklist",waiting:true}));
  const delayed = deliver({at:base,body:"Earlier request"});
  const request = deliver({at:base+1, body:"Please send transcript"});
  const sent = deliver({at:base+2,labels:["SENT"],from:"owner@gmail.example",body:"Transcript attached"});
  const confirmed = deliver({at:base+3,body:"All received"});
  const renewed = deliver({at:base+4,body:"Please resend transcript"});
  const another = deliver({at:base+5,body:"Complete"});
  const receipt = deliver({at:base+6,body:"Portal submitted"});
  const final = deliver({at:base+7,body:"Application received. Reference required"});
  const done = deliver({at:base+8,body:"Reference received"});
  const again = deliver({at:base+9,body:"Another reference required"});
  await syncGmailMailbox(config,db.pool,connectionId);
  expect(await startDueGmailDigests(db.pool,config,20,connectionId)).toBe(1);
  const {call} = await launch(run,(await runningDelivery(digest.id)).run_id,hostId);
  expect((await call("source.gmail.digest.read",{})).httpStatus).toBe(200);
  const apply = async (message:Mail,stage:string, status=200, subject="transcript") => {
    const result = await call("plugin.phd_application.mail_fact.apply",{project_id:project,application_id,
      expected_revision:(await appRow(application_id)).revision,source:{kind:"gmail",message_id:message.id,received_at:iso(message.at)},
      effect:stage==="receipt"?{kind:"submission_received"}:{kind:"item_progress",subject,stage,...(stage==="requested" && message!==again?{due_on:message===renewed?"2099-01-10":"2098-01-01"}:{})}});
    expect(result.httpStatus,JSON.stringify(result.body)).toBe(status);
    return (result.body as {data:unknown}).data;
  };
  const linked = async () => (await db.pool.query(`SELECT i.state,t.status,t.id,t.due_at FROM plugin_phd_application.application_items i
    JOIN tasks t ON i.task_id=t.id WHERE i.application_id=$1`,[application_id])).rows;
  const assistant = randomUUID();
  await seedAgentWithVersion(db.pool,{space,owner,agent:assistant,version:randomUUID()});
  await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1",[assistant]);
  await new PgProjectAgentRepository(db.pool).upsertActive({spaceId:space,projectId:project,agentId:assistant,userId:owner});
  await seedPhdSearchRuntime(db.pool,space,assistant);
  const url = "https://example.edu/admissions";
  const plan = await ok(action("plugin.phd_application.opportunity_schedule.confirm",{project_id:project,
    expected_revision:null,criteria:["Systems"],scope_kind:"specific",source_preset:"uk_then_europe",
    frequency:"weekly",timezone:"UTC",watch_urls:[url]}));
  vi.spyOn(outboundGuard,"pin").mockImplementation(publicAddressGuard.pin);
  vi.mocked(globalThis.fetch).mockImplementationOnce(async address=>{
    expect(String(address)).toBe(url);
    return new Response("<main>Systems applications open</main>",{headers:{"content-type":"text/html"}});
  });
  await scanPhdSearchSchedules(config,new Date(plan.next_run_at));
  const schedule = () => readPhdSearchSchedule(db.pool,project,owner,space);
  expect(await schedule()).toMatchObject({outcome:"queued",immediate_pending:false});
  await apply(request,"sent",404);
  expect(await schedule()).toMatchObject({immediate_pending:false});
  expect(await apply(request,"requested")).toMatchObject({outcome:"recorded"});
  const pending = await schedule();
  expect(pending).toMatchObject({immediate_pending:true,watch_urls:[url]});
  expect(await apply(request,"requested")).toMatchObject({replayed:true});
  expect(await schedule()).toEqual(pending);
  for (const minutes of [1,12]) await scanPhdSearchSchedules(config,new Date(base+minutes*60000));
  expect(await schedule()).toMatchObject({status:"active",immediate_pending:true});
  expect((await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND title='Application verification delayed'",[project])).rows).toHaveLength(1);
  const notices = await db.pool.query("SELECT user_id,content FROM activity_records WHERE project_id=$1 AND title='Application action requested' ORDER BY user_id",[project]);
  expect(notices.rows).toEqual([owner,peer].sort().map(user_id=>({user_id,content:"PhD"})));
  expect(await apply(delayed,"requested")).toMatchObject({outcome:"conflict",reason:"item_review"});
  const [{id}] = await linked();
  expect(await apply(sent,"sent")).toMatchObject({outcome:"recorded"});
  expect(await linked()).toMatchObject([{id,state:"waiting",status:"done"}]);
  expect(await apply(confirmed,"confirmed")).toMatchObject({outcome:"recorded"});
  expect(await linked()).toMatchObject([{id,state:"done",status:"done"}]);
  expect(await apply(renewed,"requested")).toMatchObject({outcome:"recorded"});
  expect(await linked()).toMatchObject([{id,state:"action",status:"inbox",due_at:new Date("2099-01-10")}]);
  expect(await apply(request,"requested",200,"portal")).toMatchObject({outcome:"recorded"});
  expect(await apply(receipt,"receipt")).toMatchObject({outcome:"recorded"});
  expect(await linked()).toEqual(expect.arrayContaining([expect.objectContaining({id,status:"inbox"}),
    expect.objectContaining({status:"done"})]));
  await ok(action("task.set_status",{task_id:id,status:"done"}));
  await ok(action("task.set_status",{task_id:id,status:"ready"}));
  expect(await apply(another,"confirmed")).toMatchObject({outcome:"conflict"});
  expect((await linked()).find(row=>row.id===id)?.status).toBe("ready");
  expect((await db.pool.query("SELECT id FROM activity_records WHERE user_id=$1 AND title='Application follow-up needs review'",[owner])).rows).toHaveLength(1);
  const portal = (await linked()).find(row=>row.id!==id);
  await ok(action("task.set_status",{task_id:portal.id,status:"ready"}));
  expect(await apply(final,"receipt")).toMatchObject({outcome:"unchanged"});
  expect((await linked()).find(row=>row.id===portal.id)?.status).toBe("ready");
  expect((await db.pool.query("SELECT id FROM activity_records WHERE user_id=$1 AND title='Check the linked application task'",[owner])).rows).toHaveLength(1);
  await db.pool.query("UPDATE plugin_phd_application.applications SET status='accepted' WHERE id=$1",[application_id]);
  expect(await apply(final,"requested",200,"references")).toMatchObject({outcome:"recorded"});
  expect(await apply(done,"confirmed",200,"references")).toMatchObject({outcome:"recorded"});
  const reference = (await linked()).find(row=>row.due_at?.getUTCFullYear()===2098 && row.state==='done');
  expect(await apply(again,"requested",200,"references")).toMatchObject({outcome:"recorded"});
  expect((await linked()).find(row=>row.id===reference.id)).toMatchObject({due_at:null,status:"inbox"});
  expect(await apply(again,"requested",200,"portal")).toMatchObject({outcome:"conflict",reason:"item_review"});
  expect((await db.pool.query("SELECT user_id FROM activity_records WHERE project_id=$1 AND title='Application follow-up needs review'",[project])).rows)
    .toEqual([{user_id:owner}]);
});

it("preserves cleared and followed dates and a reopened portal after a mail rejection", async () => {
  const {connectionId, digest, run, hostId} = await confirmedAutomation(["deadline", "rejected"]);
  const application_id = await application("Cambridge", "PhD");
  const input = {project_id: project, application_id};
  const write = (op: string, fields: Record<string,unknown>) => ok(action("plugin.phd_application."+op, {...input, ...fields}));
  const portal = await write("item.create", {kind: "application", evidence: "Portal"});
  await write("application.update_status", {status: "under_review"});
  await ok(action("task.set_status", {task_id: portal.task_id, status: "ready"}));
  const message = deliver();
  await syncGmailMailbox(config, db.pool, connectionId);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  const {call} = await launch(run, (await runningDelivery(digest.id)).run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (effect: Record<string,unknown>) => {
    const result = await call("plugin.phd_application.mail_fact.apply", {...input,
      expected_revision: (await appRow(application_id)).revision,
      source: {kind: "gmail", message_id: message.id, received_at: iso(message.at)}, effect});
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(200);
    return (result.body as {data: Record<string,unknown>}).data;
  };
  for (const kind of ["references", "decision", "other"]) {
    const item = await write("item.create", {kind, waiting: true, evidence: "Checklist"});
    expect(item.task_id).toBeNull();
    if (kind === "references") await write("item.update", {item_id: item.item_id, expected_revision: item.revision, due_on: null});
    if (kind === "decision") await db.pool.query("UPDATE plugin_phd_application.application_items SET source_kind='official',date_changed_at=now() WHERE id=$1", [item.item_id]);
    expect(await apply({kind: "deadline", deadline_kind: kind, due_on: "2027-01-06"}))
      .toMatchObject(kind === "other" ? {outcome: "recorded"} : {outcome: "conflict", reason: "newer_deadline"});
  }
  expect(await apply({kind: "status", status: "rejected"})).toMatchObject({outcome: "recorded"});
  const {revision} = (await db.pool.query("SELECT revision FROM plugin_phd_application.application_items WHERE id=$1", [portal.item_id])).rows[0];
  await write("item.update", {item_id: portal.item_id, expected_revision: revision, transition: "settle_task"});
  await write("application.update_status", {status: "under_review"});
  expect((await db.pool.query("SELECT status FROM tasks WHERE id=$1", [portal.task_id])).rows[0].status).toBe("inbox");
});

it("audits terminal deadline collisions and reverses only the linked Task cancellation of a rejected application", async () => {
  const {connectionId, digest, run, hostId} = await confirmedAutomation(["deadline", "rejected"]);
  const application_id = await application("Cambridge", "PhD");
  const input = {project_id: project, application_id};
  const write = (op: string, fields: Record<string,unknown>) => ok(action("plugin.phd_application."+op, {...input, ...fields}));
  const remove = (item: {item_id: string; revision: number}) => write("item.update", {
    item_id: item.item_id, expected_revision: item.revision, transition: "cancel",
  });
  const add = (kind: string, label: string, due_on: string) => write("item.create", {kind, label, due_on});
  const portal = await add("application", "Portal", "2027-01-05");
  await remove(portal);
  const reference = await add("references", "Prof A", "2027-01-07");
  await write("item.update", {item_id: reference.item_id, expected_revision: 1, transition: "complete"});
  const meeting = await add("meeting", "Panel", "2027-01-08");
  await remove(meeting);
  const active = await add("meeting", "Panel", "2027-01-09");
  const other = await add("references", "Prof B", "2027-01-10");
  const supplement = await write("item.create", {kind: "supplement", label: "Grades", evidence: "Registrar"});
  await write("application.update_status", {status: "rejected"});
  await ok(action("task.set_status", {task_id: supplement.task_id, status: "ready"}));
  await write("application.update_status", {status: "preparing"});
  const detail = async () => (await ok(app.inject({method: "GET",
    url: `/api/v1/queries/plugin.phd_application.application.get?input=${encodeURIComponent(JSON.stringify(input))}`})))
    .items.find((i: {id: string}) => i.id === supplement.item_id);
  expect(await detail()).toMatchObject({state: "action", task_id: supplement.task_id});
  const message = deliver();
  await syncGmailMailbox(config, db.pool, connectionId);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  const {call} = await launch(run, (await runningDelivery(digest.id)).run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (effect: Record<string,unknown>) => {
    const result = await call("plugin.phd_application.mail_fact.apply", {...input,
      expected_revision: (await appRow(application_id)).revision,
      source: {kind: "gmail", message_id: message.id, received_at: iso(message.at)}, effect});
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(200);
    return (result.body as {data: Record<string,unknown>}).data;
  };
  const denied = await call("plugin.phd_application.mail_fact.apply",{...input,expected_revision:(await appRow(application_id)).revision,
    source:{kind:"gmail",message_id:message.id,received_at:iso(message.at)},effect:{kind:"item_progress",subject:"transcript",stage:"requested"}});
  expect(denied.httpStatus).toBe(404);
  const before = await appRow(application_id);
  for (const [deadline_kind, label, due_on] of [
    ["application", "Portal", "2027-01-06"], ["references", "Prof A", "2027-01-11"], ["meeting", "Panel", "2027-01-08"],
  ]) {
    const effect = {kind: "deadline", deadline_kind, label, due_on};
    const fact = await apply(effect);
    expect(fact).toMatchObject({outcome: "conflict", reason: "ambiguous_deadline", replayed: false});
    expect(await apply(effect)).toEqual({...fact, replayed: true});
  }
  expect(await appRow(application_id)).toEqual(before);
  expect((await db.pool.query(`SELECT due_on::text,label FROM plugin_phd_application.application_items
    WHERE id=ANY($1::text[]) ORDER BY due_on`, [[active.item_id,other.item_id]])).rows)
    .toEqual([{due_on: "2027-01-09", label: "Panel"}, {due_on: "2027-01-10", label: "Prof B"}]);
  expect(await apply({kind: "status", status: "rejected"})).toMatchObject({outcome: "recorded"});
  const linked = async () => (await db.pool.query(`SELECT t.status,i.auto_cancelled_at,i.settled_task_at
    FROM plugin_phd_application.application_items i JOIN tasks t ON t.id=i.task_id WHERE i.id=$1`, [supplement.item_id])).rows[0];
  expect((await linked()).status).toBe("ready");
  const pending = await detail();
  expect(pending).toMatchObject({settlement_pending: true});
  await write("item.update", {item_id: supplement.item_id, expected_revision: pending.revision, transition: "settle_task"});
  expect(await linked()).toMatchObject({status: "cancelled", auto_cancelled_at: expect.any(Date)});
  await write("application.update_status", {status: "preparing"});
  expect(await linked()).toEqual({status: "inbox", auto_cancelled_at: null, settled_task_at: null});
  await write("application.update_status", {status: "rejected"});
  expect((await linked()).status).toBe("cancelled");
  await ok(action("task.set_status", {task_id: supplement.task_id, status: "ready"}));
  await ok(action("task.set_status", {task_id: supplement.task_id, status: "cancelled"}));
  await write("application.update_status", {status: "preparing"});
  expect(await linked()).toEqual({status: "cancelled", auto_cancelled_at: null, settled_task_at: null});
});

it("ADR 0040 §2: one mailbox updates several Projects, each rule isolated to its own Project", async () => {
  const firstProject = project;
  const {hostId, connectionId} = await confirmedAutomation();
  project = String((await new PgProjectRepository(db.pool).create({spaceId: space, userId: owner}, {name: "Another applicant project"})).id);
  await ok(action("official_plugin.project_binding.bind", {plugin_id: "phd_application", project_id: project}));
  const {run} = await ownerConversation(hostId);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect(drafted.modelResult.ok, JSON.stringify(drafted)).toBe(true);
  const accepted = await accept(String(drafted.modelResult.proposal_id));
  expect(accepted.statusCode, accepted.body).toBe(200);
  // Many-to-many: the same mailbox now has one live rule in each Project, each with its own consent for exactly its Project.
  const live = (await db.pool.query(`SELECT d.project_id,d.gmail_connection_id,g.project_id AS consent_project FROM gmail_digests d
    JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.space_id=$1 AND d.kind='application' AND d.status<>'ended' ORDER BY d.created_at`, [space])).rows;
  expect(live).toEqual([
    {project_id: firstProject, gmail_connection_id: connectionId, consent_project: firstProject},
    {project_id: project, gmail_connection_id: connectionId, consent_project: project},
  ]);
});

it("is offered in conversation and exempt from the mail-read write refusal only for its owner-only tools", () => {
  expect(CONVERSATION_TOOL_ALLOWANCE).toEqual(expect.arrayContaining(["source.gmail.application_updates.propose", "source.gmail.application_updates.list", "source.gmail.application_updates.set_status"]));
  expect(CONVERSATION_TOOL_ALLOWANCE).not.toContain("source.gmail.application_updates.flag");
});

it("confirms one rule in the owner's private conversation on its Agent and model, then records only checked external facts from new inbox mail", async () => {
  // A conversation read by someone outside the Project is refused before anything is drafted (ADR 0035 §1 lets
  // the owner enable it from a Room or the mainline only while every reader works in the Project).
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const roomRun = randomUUID();
  await seedRun(db.pool, { id: roomRun, space, owner, agent: randomUUID(), version: randomUUID() });
  const outside = await roomConversation([owner, admin]);
  await db.pool.query(`UPDATE runs SET visibility='space_shared',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4 WHERE id=$1`, [roomRun, owner, project, outside.session]);
  expect((await proposeGmailApplicationUpdates(db.pool, config, roomRun, space, {}, randomUUID())).modelResult).toMatchObject({ ok: false, error: "gmail_digest_owner_turn_required" });

  const { run, session, hostId } = await ownerConversation();
  const old = deliver({ at: Date.now() - 120_000 });
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview", "rejected", "submission_received", "deadline"] }, randomUUID());
  expect(drafted.modelResult.ok, JSON.stringify(drafted)).toBe(true);
  const card = (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(card).toMatchObject({ proposal_type: "gmail_digest_create", visibility: "private", owner_user_id: owner, project_id: null });
  expect(card.summary).toContain("synthetic-model-a");
  expect(card.payload_json).toMatchObject({ kind: "application", effects: ["interview", "rejected", "submission_received", "deadline"], runtime_binding: { model_label: expect.stringContaining("synthetic-model-a") } });
  as(admin);
  expect((await accept(card.id)).statusCode).toBe(404);
  as(owner);
  expect((await accept(card.id)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [card.id])).rows[0];
  // ADR 0036: it runs in the owner's private execution conversation on the confirmed configuration, not in this one.
  expect(digest).toMatchObject({ kind: "application", status: "active", local_time: null, notice_session_id: null });
  expect(digest.session_id).not.toBe(session);
  expect((await db.pool.query(`SELECT user_id,room_id,metadata_json FROM sessions WHERE id=$1`, [digest.session_id])).rows[0])
    .toMatchObject({ user_id: owner, room_id: null, metadata_json: { gmail_application_execution: true } });
  expect((await db.pool.query(`SELECT plugin_id,purpose,scope FROM plugin_data_grants WHERE id=$1`, [digest.grant_id])).rows[0]).toEqual({ plugin_id: "core:gmail_digest", purpose: "application_update", scope: "project" });

  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const {application_id: oxford, task_ids: [portalTask]} = await ok(action("plugin.phd_application.application.create", {
    project_id: project, institution: "University of Oxford", program: "DPhil in Engineering",
    create_tasks: true, items: [{kind: "application", due_on: "2027-02-02"}],
  }));
  await db.pool.query(`UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1`, [oxford]);
  // Synthetic receipt times a minute back, after the rule's coverage start and before the person's own edit below.
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds' WHERE id=$1`, [digest.id]);
  const base = Math.floor(Date.now() / 1000) * 1000 - 50_000;
  const chat = deliver({ at: base });
  const spam = deliver({ at: base + 1000, labels: ["SPAM"] });
  const sent = deliver({ at: base + 2000, labels: ["SENT"] });
  const moved = deliver({ at: base + 3000, subject: `${SUBJECT_MARK} Interview date`, body: `${BODY_MARK} Your interview is now on 2027-01-20.` });
  const rejection = deliver({ at: base + 4000, subject: `${SUBJECT_MARK} Your application`, body: `${BODY_MARK} We regret to inform you.` });
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  // Every new inbox message, without keywords; never old, spam or sent mail. Ids and times only.
  expect((await items(digest.id)).map((row) => row.google_message_id)).toEqual([chat.id, moved.id, rejection.id]);
  expect((await items(digest.id)).every((row) => row.status === "pending")).toBe(true);
  const stored = JSON.stringify((await db.pool.query(`SELECT * FROM gmail_digest_mail_items`)).rows);
  expect(stored).not.toContain(SUBJECT_MARK);
  expect(stored).not.toContain(BODY_MARK);
  void old; void spam; void sent;

  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  const delivery = (await db.pool.query(`SELECT dl.message_ids,r.id AS run_id,r.trigger_origin,r.visibility,r.permission_snapshot_json FROM gmail_digest_deliveries dl JOIN runs r ON r.id=dl.run_id WHERE dl.digest_id=$1`, [digest.id])).rows[0];
  expect(delivery).toMatchObject({ message_ids: [chat.id, moved.id, rejection.id], trigger_origin: "automation", visibility: "private" });
  expect(delivery.permission_snapshot_json.tool_grants.map((grant: { action_id: string }) => grant.action_id).sort()).toEqual([...APPLICATION_UPDATE_RUN_TOOLS].sort());
  const { loadRun, call, tool } = await launch(run, delivery.run_id, hostId);
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  const mail = (read.body as { data: { items: { id: string; internal_date: string; text: string }[] } }).data.items;
  expect(mail.map((item) => item.id)).toEqual([chat.id, moved.id, rejection.id]);
  expect(mail[0]!.text).toContain("talk about your application");
  const listed = await call("plugin.phd_application.application.list", { project_id: project });
  expect(listed.httpStatus, JSON.stringify(listed.body)).toBe(200);

  const apply = (applicationId: string, message: { id: string; at: number }, effect: Record<string, unknown>, revision: number, receivedAt = iso(message.at)) =>
    call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: applicationId, expected_revision: revision, source: { kind: "gmail", message_id: message.id, received_at: receivedAt }, effect });
  const factOf = (response: OperationToolResponse) => (response.body as { data: Record<string, unknown> }).data;
  // "Quick chat" is an interview invitation by meaning: recorded once, replayed thereafter.
  let r = await apply(eth, chat, { kind: "status", status: "interview" }, (await appRow(eth)).revision);
  expect(r.httpStatus, JSON.stringify(r.body)).toBe(200);
  expect(factOf(r)).toMatchObject({ outcome: "recorded", before: "planning", after: "interview", replayed: false, source_message_id: chat.id });
  expect(await appRow(eth)).toMatchObject({ status: "interview" });
  r = await apply(eth, chat, { kind: "status", status: "interview" }, 1);
  expect(factOf(r)).toMatchObject({ outcome: "recorded", replayed: true });
  // The gate refuses what the rule or the Run never allowed: an effect outside the rule, a message the Run was
  // not given, a receipt time other than the message's own.
  expect((await apply(eth, chat, { kind: "status", status: "offer" }, (await appRow(eth)).revision)).httpStatus).toBe(404);
  expect((await apply(eth, old, { kind: "status", status: "rejected" }, (await appRow(eth)).revision)).httpStatus).toBe(404);
  expect((await apply(eth, rejection, { kind: "status", status: "rejected" }, (await appRow(eth)).revision, iso(rejection.at + 1000))).httpStatus).toBe(404);
  // A stale revision writes nothing and is not stored, so a later read can decide it.
  r = await apply(eth, moved, { kind: "deadline", deadline_kind: "interview", due_on: "2027-01-20" }, 1);
  expect(factOf(r)).toMatchObject({ outcome: "conflict", reason: "revision_conflict" });
  r = await apply(eth, moved, { kind: "deadline", deadline_kind: "interview", due_on: "2027-01-20" }, (await appRow(eth)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "recorded", before: null, after: "2027-01-20" });
  // An older message never moves a date or a status set after it was received.
  r = await apply(eth, chat, { kind: "deadline", deadline_kind: "interview", due_on: "2027-01-10" }, (await appRow(eth)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "conflict", reason: "newer_deadline", before: "2027-01-20" });
  r = await apply(oxford, chat, { kind: "submission_received" }, (await appRow(oxford)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "recorded", before: "planning", after: "submitted" });
  const portal = async () => (await db.pool.query('SELECT status FROM tasks WHERE id=$1', [portalTask])).rows[0]?.status;
  const readPortal = async () => {
    const input = encodeURIComponent(JSON.stringify({project_id: project, application_id: oxford}));
    return (await ok(app.inject({method: 'GET', url: `/api/v1/queries/plugin.phd_application.application.get?input=${input}`}))).items
      .find((item: {kind: string}) => item.kind === 'application');
  };
  expect(await portal()).toBe("inbox");
  expect(await readPortal()).toMatchObject({state: "done", settlement_pending: true});
  const settle = async () => {
    const item = await readPortal();
    return action("plugin.phd_application.item.update", {
      project_id: project, application_id: oxford, item_id: item.id, expected_revision: item.revision, transition: "settle_task",
    });
  };
  await ok(settle());
  expect(await portal()).toBe("done");
  await ok(action("task.set_status", {task_id: portalTask, status: "inbox"}));
  expect((await readPortal()).settlement_pending).toBeUndefined();
  expect((await settle()).statusCode).toBe(409);
  expect(await portal()).toBe("inbox");
  r = await apply(oxford, rejection, { kind: "status", status: "rejected" }, (await appRow(oxford)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "recorded", after: "rejected" });
  r = await apply(oxford, chat, { kind: "status", status: "interview" }, (await appRow(oxford)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "conflict", reason: "newer_status", before: "rejected" });
  expect(await appRow(oxford)).toMatchObject({ status: "rejected" });
  // The person's own later change wins over mail received before it.
  await ok(action("plugin.phd_application.application.update_status", { project_id: project, application_id: eth, status: "offer" }));
  r = await apply(eth, rejection, { kind: "status", status: "rejected" }, (await appRow(eth)).revision);
  expect(factOf(r)).toMatchObject({ outcome: "conflict", reason: "newer_status", before: "offer" });
  expect((await db.pool.query(`SELECT id FROM plugin_phd_application.application_history
    WHERE project_id=$1 AND operation='mail_fact.apply'`, [project])).rows).toEqual([]);
  // Older builds may already have written a generic Gmail entry. Neither journal surface may return it.
  await db.pool.query(`INSERT INTO plugin_phd_application.application_history
    (space_id,project_id,user_id,application_id,id,project_shared,actor_kind,actor_id,source,operation,changes)
    VALUES($1,$2,$3,$4,$5,true,'agent',$6,'automatic','mail_fact.apply',$7::jsonb)`,
  [space, project, owner, eth, randomUUID(), (await loadRun()).agent_id,
    JSON.stringify([{area: "application", field: "status", before: "planning", after: "interview"}])]);
  const reads = ["application.get", "application.summary"].map(key => `plugin.phd_application.${key}`);
  const inputs = [{ project_id: project, application_id: eth }, { project_id: project }];
  const checkJournals = (detail: any, overview: any) => {
    expect(detail.application.status).toBe("offer");
    expect(detail.items).toContainEqual(expect.objectContaining({ kind: "interview", due_on: "2027-01-20" }));
    expect(detail.history).toContainEqual(expect.objectContaining({ operation: "application.update_status",
      changes: expect.arrayContaining([{area: "application", field: "status", before: null, after: "offer"}]) }));
    expect(overview.by_status.offer).toBe(1);
    for (const journal of [detail.history, overview.recent_changes]) {
      expect(journal.map((entry: { operation: string }) => entry.operation)).not.toContain("mail_fact.apply");
      expect(JSON.stringify(journal)).not.toMatch(/"before":"interview"|2027-01-20/);
    }
  };
  for (const user of [owner, peer]) {
    as(user);
    const results = await Promise.all(reads.map((name, i) => app.inject({ method: "GET",
      url: `/api/v1/queries/${name}?input=${encodeURIComponent(JSON.stringify(inputs[i]))}` })));
    for (const result of results) expect(result.statusCode, result.body).toBe(200);
    checkJournals(results[0]!.json().data, results[1]!.json().data);
  }
  as(owner);
  const shared = await ownerRoomTurn(run, session, [owner, peer]);
  for (const [sessionId, visibility] of [[session, "private"], [shared.session, "selected_users"]] as const) {
    const turn = await ownerTurn(run, sessionId, reads, visibility);
    if (visibility === "selected_users") await grantRunReaders(turn, [owner, peer]);
    const row = await loadRunRow(turn);
    const results = [];
    for (const [i, name] of reads.entries()) {
      const result = await toolCall(row, name, inputs[i]!) as OperationToolResponse;
      expect(result.httpStatus, JSON.stringify(result)).toBe(200);
      results.push((result.body as { data: unknown }).data);
    }
    checkJournals(results[0], results[1]);
    const privateDetail = await toolCall(row, reads[0]!, {project_id: project, application_id: oxford}) as OperationToolResponse;
    if (visibility === "private") {
      expect(privateDetail.httpStatus).toBe(200);
      expect(privateDetail.body).toMatchObject({data: {application: {status: "rejected"}, history: [
        expect.objectContaining({operation: "item.update"}),
        expect.objectContaining({operation: "application.create"}),
      ]}});
    } else expect(privateDetail.httpStatus).toBe(404);
    expect((await loadRunRow(turn)).context_taint_json ?? {}).not.toMatchObject({
      plugin_reads: expect.arrayContaining([expect.objectContaining({plugin_id: "core:gmail_digest"})]),
    });
  }
  // An unclear message is kept for the owner instead of guessed.
  // Through the Run's own Agent tool transport (policy, egress after the mail read, the executor).
  const flagged = await tool("source.gmail.application_updates.flag", { message_id: rejection.id, reason: "ambiguous_application", candidate_application_ids: [eth, oxford] });
  expect(JSON.stringify(flagged)).toContain("review");
  expect((await items(digest.id)).find((row) => row.google_message_id === rejection.id)).toMatchObject({ status: "review" });
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: old.id, reason: "unclear_fact" }))).toContain("gmail_digest_message_unknown");
  // Outside a Run tool request nothing is known about the caller's launch: nothing is kept.
  expect((await flagGmailApplicationMessage(db.pool, await loadRun(), { message_id: chat.id, reason: "unclear_fact" })).modelResult).toMatchObject({ ok: false, error: "gmail_digest_unavailable" });

  // A person and the owner's ordinary turn never reach the fact command.
  expect((await action("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: 1, source: { kind: "gmail", message_id: chat.id, received_at: iso(chat.at) }, effect: { kind: "status", status: "interview" } })).statusCode).toBe(404);
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [delivery.run_id]);
  const reply = await settleGmailDigestRun(db.pool, config, await loadRun(), "Recorded an interview at ETH Zurich; kept one message for you.", (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, delivery.run_id, { content }));
  expect(reply).toMatchObject({ session_id: digest.session_id });
  expect((await items(digest.id)).map((row) => [row.google_message_id, row.status, row.reason])).toEqual([[chat.id, "review", "conflict"], [moved.id, "done", null], [rejection.id, "review", "ambiguous_application"]]);
  expect((await db.pool.query(`SELECT next_run_at>now() AS batched FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].batched).toBe(true);

  // The owner queries in conversation (content-free) and sees what was recorded.
  const listing = await listGmailApplicationUpdates(db.pool, config, run, space);
  expect(listing.modelResult).toMatchObject({ ok: true, automations: [expect.objectContaining({ digest_id: digest.id, status: "active", effects: ["interview", "rejected", "submission_received", "deadline"], mail_items: { pending: 0, review: 2, failed: 0 } })] });
  expect(JSON.stringify(listing.modelResult)).not.toContain(SUBJECT_MARK);
  const facts = await app.inject({ method: "GET", url: `/api/v1/queries/plugin.phd_application.mail_fact.list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` });
  expect(facts.statusCode, facts.body).toBe(200);
  expect(facts.json().data.items.filter((item: { outcome: string }) => item.outcome === "recorded")).toHaveLength(4);
  as(peer);
  const peerFacts = await app.inject({ method: "GET", url: `/api/v1/queries/plugin.phd_application.mail_fact.list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` });
  expect(peerFacts.statusCode === 200 ? peerFacts.json().data.items : []).toEqual([]);
  as(owner);
});

it("pauses and changes the rule in conversation, waits for its own Agent and model, and gives up a failing message alone", async () => {
  const { connectionId, run, hostId, session, digest } = await confirmedAutomation();
  expect(digest.effects).toContain("contact");
  // Pausing narrows in place; mail received while paused is never recorded.
  expect((await setGmailApplicationUpdatesStatus(db.pool, run, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true, status: "paused" });
  deliver();
  await syncGmailMailbox(config, db.pool, connectionId);
  expect(await items(digest.id)).toEqual([]);
  // Changing or resuming is a new card, which updates the same automation — drafted through the Agent tool
  // transport in a turn that has just read the owner's mail, which no longer blocks it.
  const turnRun = randomUUID();
  const source = (await db.pool.query(`SELECT agent_id,agent_version_id FROM runs WHERE id=$1`, [run])).rows[0];
  await seedRun(db.pool, { id: turnRun, space, owner, agent: source.agent_id, version: source.agent_version_id, existingAgent: true });
  const grants = ["source.gmail.application_updates.propose", "source.gmail.application_updates.list"].map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: true }));
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$5::jsonb WHERE id=$1`,
    [turnRun, owner, project, session, JSON.stringify({ tool_grants: grants })]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, turnRun]);
  await persistRunContextTaint(db.pool, { runId: turnRun, spaceId: space, instructingUserId: owner, runVisibility: "private", items: [{ ownerUserId: owner, visibility: "private" }],
    pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }] });
  const turn = (await db.pool.query<AgentRunRecord>(`SELECT * FROM runs WHERE id=$1`, [turnRun])).rows[0]!;
  const drafted = await new CliAgentToolTransport(config, { actionEventSink: async () => {} }).call(turn, { id: randomUUID(), name: "source.gmail.application_updates.propose", arguments: { effects: ["interview"], digest_id: digest.id } });
  expect(JSON.stringify(drafted)).toContain("proposal_id");
  const change = { modelResult: { proposal_id: (await db.pool.query(`SELECT id FROM proposals WHERE created_by_run_id=$1`, [turnRun])).rows[0].id } };
  expect((await db.pool.query(`SELECT summary FROM proposals WHERE id=$1`, [change.modelResult.proposal_id])).rows[0].summary).toContain("changes the one existing automation named on this card");
  expect((await accept(String(change.modelResult.proposal_id))).statusCode).toBe(200);
  const changed = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(changed).toMatchObject({ status: "active", effects: ["interview"] });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE space_id=$1 AND kind='application'`, [space])).rows[0].n).toBe(1);

  const failing = deliver({ at: Math.floor(Date.now() / 1000) * 1000 + 3000 });
  await syncGmailMailbox(config, db.pool, connectionId);
  expect((await items(digest.id)).map((row) => row.google_message_id)).toEqual([failing.id]);
  // ADR 0036: another model chosen in the conversation it was asked in does not touch it; the configuration is its own.
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1`, [session, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-b", category: "model" }])]);
  // Its own execution conversation switched to another model: nothing runs until the owner confirms a new card.
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1`, [changed.session_id, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-b", category: "model" }])]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].last_error_code).toBe("gmail_digest_runtime_changed");
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1`, [changed.session_id, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-a", category: "model" }])]);
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    await db.pool.query(`UPDATE gmail_digests SET retry_not_before=NULL,next_run_at=NULL,status='active' WHERE id=$1`, [digest.id]);
    const started = await startGmailDigestDelivery(db.pool, config, digest.id);
    expect(started, JSON.stringify((await db.pool.query(`SELECT last_error_code,retry_not_before FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])).toBe("started");
    const runId = (await db.pool.query(`SELECT run_id FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digest.id])).rows[0].run_id;
    // The confirmed model had the mail (its read was released to this launch), then the Run failed.
    const { loadRun, call } = await launch(run, runId, hostId);
    expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
    await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [runId]);
    await settleGmailDigestRun(db.pool, config, await loadRun(), null, async () => null);
    const failedRun = await loadRun();
    expect((await recordHostThreadOutcome(config, failedRun.host_task_thread_id!, failedRun, false)).claim).toBe("released");
    expect((await items(digest.id))[0]).toMatchObject({ attempts: attempt, status: attempt < 3 ? "pending" : "failed" });
  }
  expect((await items(digest.id))[0]).toMatchObject({ reason: "read_failed" });
  // Ending in conversation ends its Gmail permission too.
  expect((await setGmailApplicationUpdatesStatus(db.pool, run, space, { digest_id: digest.id, status: "ended" }, config)).modelResult).toMatchObject({ ok: true, status: "ended" });
  expect((await db.pool.query(`SELECT status FROM plugin_data_grants WHERE id=$1`, [changed.grant_id])).rows[0].status).toBe("revoked");
});

// ---------------------------------------------------------------------------
// Regressions of the review of ADR 0034 (one per finding)
// ---------------------------------------------------------------------------

it("backfills only prepared owner mail from the current launch through the private verifier despite stale conversation reads", async () => {
  const { connectionId, run, hostId, digest, session } = await confirmedAutomation(["submission_received", "contact", "item_progress"]);
  const target = await application("Mail University", "Engineering");
  const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
  const generation = (await db.pool.query("SELECT generation FROM gmail_connections WHERE id=$1", [connectionId])).rows[0].generation;
  const grant = await new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
    { consentId: "core:gmail", projectId: project, connectionId, generation, purpose: "on_demand_read" });
  const read = "source.gmail.mail.read", propose = "source.gmail.application_updates.propose";
  const room = await ownerRoomTurn(run, session, [owner, peer]);
  const turn = await memberTurn(run, owner, room.session, [read, propose]);
  let launchId = randomUUID();
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1", [turn.id, launchId]);
  const transport = new CliAgentToolTransport(config, { actionEventSink: async () => {} });
  const invoke = async (name: string, args: Record<string, unknown>) =>
    transport.call(await loadRunRow(turn.id), { id: randomUUID(), name, arguments: args }, undefined, { launchId, startedAt: Date.now() });
  await persistRunContextTaint(db.pool, { runId: turn.id, spaceId: space, instructingUserId: owner, runVisibility: "private",
    items: [{ ownerUserId: admin, visibility: "private" }], pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive",
      owner_user_id: owner, gmail_scope: { project_id: project, grant_id: randomUUID() } }] });
  const receipt = deliver({ at: Date.now() - 2 * 86400000, labels: ["IMPORTANT"] });
  const sent = deliver({ at: receipt.at + 1, labels: ["SENT"] });
  const reviewed = deliver({ at: receipt.at + 2 });
  deliver({ labels: ["TRASH"] });
  await db.pool.query(`INSERT INTO gmail_digest_mail_items(digest_id,google_message_id,space_id,owner_user_id,received_at,recorded_at,status,reason,updated_at)
    VALUES($1,$2,$3,$4,$5,now(),'review','conflict',now())`, [digest.id, reviewed.id, space, owner, iso(reviewed.at)]);
  const search = await invoke(read, { query: "application", prepare_application_backfill: true }) as OperationToolResponse;
  expect(search.httpStatus, JSON.stringify(search.body)).toBe(200);
  launchId = randomUUID();
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1", [turn.id, launchId]);
  // Which automation the selected mail is for is named (ADR 0039 §3); without it the person is asked.
  expect(await invoke(propose, { backfill_read_mail: true })).toMatchObject({ error: "gmail_digest_target_ambiguous" });
  expect(await invoke(propose, { backfill_read_mail: true, digest_id: digest.id })).toMatchObject({ error: "gmail_backfill_no_selection" });
  expect((await invoke(read, { query: "application", prepare_application_backfill: true }) as OperationToolResponse).httpStatus).toBe(200);
  const draft = await invoke(propose, { backfill_read_mail: true, digest_id: digest.id }) as { proposal_id?: string };
  expect(draft, JSON.stringify(draft)).toHaveProperty("proposal_id");
  const card = (await db.pool.query("SELECT summary,payload_json FROM proposals WHERE id=$1", [draft.proposal_id])).rows[0];
  expect(card.payload_json.backfill.message_count).toBe(3);
  expect(card.summary).toContain("3 distinct incoming or sent messages");
  expect(await items(digest.id)).toHaveLength(1);
  // Revoking the exact read grant invalidates even the already-drafted card.
  await db.pool.query("UPDATE plugin_data_grants SET status='revoked',revoked_at=now() WHERE id=$1", [grant]);
  const refused = await accept(draft.proposal_id!);
  expect(refused.statusCode, refused.body).toBe(409);
  expect(await items(digest.id)).toHaveLength(1);
  await db.pool.query("UPDATE plugin_data_grants SET status='active',revoked_at=NULL WHERE id=$1", [grant]);
  // An older round read the receipt without recording anything. Only an explicit backfill can reopen it.
  await db.pool.query(`INSERT INTO gmail_digest_mail_items(digest_id,google_message_id,space_id,owner_user_id,received_at,recorded_at,status,updated_at)
    VALUES($1,$2,$3,$4,$5,now(),'done',now())`, [digest.id, receipt.id, space, owner, iso(receipt.at)]);
  const [other] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const ongoing = await runningDelivery(digest.id);
  const worker = await launch(run, ongoing.run_id, hostId);
  expect((await worker.call("source.gmail.digest.read", {})).body).toMatchObject({ data: { items: [{ id: other!.id }] } });
  const accepted = await accept(draft.proposal_id!);
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect((await db.pool.query("SELECT proposal_id FROM gmail_digests WHERE id=$1", [digest.id])).rows[0].proposal_id).toBe(digest.proposal_id);
  expect((await runningDelivery(digest.id)).id).toBe(ongoing.id);
  await worker.tool("source.gmail.application_updates.flag", { message_id: other!.id, reason: "no_update" });
  expect(await settleAs(ongoing.run_id, digest.session_id, "succeeded", "Existing round completed.")).not.toBeNull();
  await releaseThread(ongoing.run_id);
  expect((await items(digest.id)).map(row => row.status)).toEqual(["pending", "pending", "review", "done"]);
  expect((await listGmailApplicationUpdates(db.pool, config, turn.id, space, draft.proposal_id)).modelResult)
    .toMatchObject({ ok: false, error: "gmail_backfill_private_results" });
  const privateTurn = await memberTurn(run, owner, session, ["source.gmail.application_updates.list"]);
  const report = await listGmailApplicationUpdates(db.pool, config, privateTurn.id, space, draft.proposal_id);
  expect(report.modelResult).toMatchObject({ backfill: { items: [
    { message_id: reviewed.id, status: "review", reason: "conflict", shared_facts_posted: 0 },
    { message_id: sent.id, status: "pending" }, { message_id: receipt.id, status: "pending" },
  ] } });
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  const { call } = await launch(run, delivery.run_id, hostId);
  const reread = await call("source.gmail.digest.read", {});
  expect(reread.body).toMatchObject({ data: { items: [expect.objectContaining({ id: receipt.id }), expect.objectContaining({ id: sent.id, direction: "sent" })] } });
  const applied = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: target,
    expected_revision: (await appRow(target)).revision, source: { kind: "gmail", message_id: receipt.id, received_at: iso(receipt.at) },
    effect: { kind: "submission_received" } });
  expect(applied.httpStatus, JSON.stringify(applied.body)).toBe(200);
  expect(await appRow(target)).toMatchObject({ status: "submitted" });
  // An old sent message has no matching request. Keep the private decision without resurfacing an alert.
  const conflict = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: target,
    expected_revision: (await appRow(target)).revision, source: { kind: "gmail", message_id: sent.id, received_at: iso(sent.at) },
    effect: { kind: "item_progress", subject: "transcript", stage: "sent" } });
  expect(conflict.body).toMatchObject({ data: { outcome: "conflict", reason: "item_review", project_shared: true } });
  expect((await db.pool.query("SELECT id FROM activity_records WHERE project_id=$1 AND title='Application follow-up needs review'", [project])).rows).toEqual([]);
});

it("an earlier on-demand read in the same private conversation does not block the automation's facts; an unverified or ended one still does", async () => {
  const { connectionId, run, session, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  // The owner read mail on demand here before, under their live Gmail consent for this Project (verified at that release).
  const generation = (await db.pool.query(`SELECT generation FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0].generation;
  const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
  const onDemand = await new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
    { consentId: "core:gmail", projectId: project, connectionId, generation, purpose: "on_demand_read" });
  // In its private execution conversation (ADR 0036: where the automation runs), an earlier turn of the owner's.
  await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [run, digest.session_id]);
  await persistRunContextTaint(db.pool, { runId: run, spaceId: space, instructingUserId: owner, runVisibility: "private", items: [{ ownerUserId: owner, visibility: "private" }],
    pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner, gmail_scope: { project_id: project, grant_id: onDemand } }] });
  const [first, second] = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  // The automation Run inherits that read (merge-only taint): the isolation stays, it is checked, not dropped.
  expect((await loadRunRow(runId)).context_taint_json).toMatchObject({ plugin_reads: [expect.objectContaining({ plugin_id: "core:gmail", owner_user_id: owner, gmail_scope: { project_id: project, grant_id: onDemand } })] });
  const { call } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (message: Mail) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status: "interview" } });
  // That consent ended: the earlier read is no longer verified, and nothing is recorded.
  await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now() WHERE id=$1`, [onDemand]);
  expect((await apply(first!)).httpStatus).toBe(404);
  await db.pool.query(`UPDATE plugin_data_grants SET status='active',revoked_at=NULL WHERE id=$1`, [onDemand]);
  const recorded = await apply(first!);
  expect(recorded.httpStatus, JSON.stringify(recorded.body)).toBe(200);
  expect((recorded.body as { data: Record<string, unknown> }).data).toMatchObject({ outcome: "recorded", after: "interview" });
  // A read whose owner or Project consent cannot be verified keeps every later fact of the Run refused.
  await persistRunContextTaint(db.pool, { runId, spaceId: space, instructingUserId: owner, runVisibility: "private", items: [],
    pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner }] });
  expect((await apply(second!)).httpStatus).toBe(404);
  void session;
});

it("runs only on the confirmed model: a model missing from the cached picker is left to the strict live session, and a Run that fell back to another is given none", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  // Claude Code's cached picker no longer lists the confirmed model: the turn starts and its live session must
  // apply exactly that model or fail (`sessions/sessionConfig.ts`); no fallback to the runtime's default.
  await advertiseModels(hostId, ["synthetic-model-b"]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  // The confirmed model is applied strictly: never a saved selection the runtime may drop for its default.
  const override = (await loadRunRow(runId)).model_override_json as Record<string, unknown>;
  expect(override.acp_session_config).toEqual([{ id: "model", type: "select", value: "synthetic-model-a", category: "model" }]);
  expect(override).not.toHaveProperty("acp_session_config_source");
  expect(override).not.toHaveProperty("acp_session_config_dropped");
  // A Run that nonetheless ended up on another model (its selection dropped) is given no mail at all.
  await db.pool.query(`UPDATE runs SET model_override_json=model_override_json||$2::jsonb WHERE id=$1`, [runId,
    JSON.stringify({ acp_session_config_dropped: [{ id: "model", category: "model", value: "synthetic-model-a", reason: "not_applied" }] })]);
  const { call } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).not.toBe(200);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows[0].n).toBe(0);
});

it("binds each delivery to the rule version it was started for: a changed rule ends the earlier Run's reads, facts and settlement", async () => {
  const { connectionId, run, session, hostId, digest, proposalId } = await confirmedAutomation(["interview", "rejected"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [first, second] = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const oldDelivery = await runningDelivery(digest.id);
  expect((await loadRunRow(oldDelivery.run_id)).contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { kind: "application", rule_version: proposalId } } });
  const { call, tool, loadRun } = await launch(run, oldDelivery.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (message: Mail, status: string) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status } });
  expect((await apply(first!, "interview")).httpStatus).toBe(200);
  // The owner changes the rule while that Run is still going (a new card, accepted in their conversation).
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview"] }, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [oldDelivery.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  // The earlier version's Run records and flags nothing more, even an effect both versions allow, and settles nothing.
  expect((await apply(second!, "interview")).httpStatus).toBe(404);
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: second!.id, reason: "unclear_fact" }))).toContain("gmail_digest_unavailable");
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [oldDelivery.run_id]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), "Recorded one interview.", (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, session, oldDelivery.run_id, { content }))).toBeNull();
  expect((await items(digest.id)).find((row) => row.google_message_id === second!.id)).toMatchObject({ status: "pending", attempts: 0 });
  // The waiting message goes to a delivery of the new version, once the earlier turn has left the conversation
  // (its chat finalizer completed it, storing no reply).
  const ended = await loadRun();
  expect((await recordHostThreadOutcome(config, ended.host_task_thread_id!, ended, true)).claim).toBe("released");
  await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,summary,metadata_json,created_at)
    VALUES ($1,$2,$3,9999,'chat_completed','succeeded','',$4::jsonb,now())`, [randomUUID(), space, ended.id, "{}"]);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
  const restarted = await startGmailDigestDelivery(db.pool, config, digest.id);
  expect(restarted, JSON.stringify((await db.pool.query(`SELECT last_error_code,retry_not_before FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])).toBe("started");
  const next = await runningDelivery(digest.id);
  expect((await loadRunRow(next.run_id)).contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { rule_version: String(drafted.modelResult.proposal_id) } } });
});

it("delivers only into the owner's private conversation: never a Room, even one nobody else reads yet", async () => {
  const { connectionId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  // An automation whose conversation is (now) a Room — here with no other member — is never started there.
  const solo = await roomConversation([owner]);
  await db.pool.query(`UPDATE gmail_digests SET session_id=$2 WHERE id=$1`, [digest.id, solo.session]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].last_error_code).toBe("gmail_digest_audience_not_owner");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [digest.id])).rows[0].n).toBe(0);
});

it("answers the mail-fact ledger to an Agent only in the owner's own private conversation, never into a Room", async () => {
  const { run, session } = await confirmedAutomation(["interview"]);
  const turn = await ownerTurn(run, session, ["plugin.phd_application.mail_fact.list"]);
  const privateRead = await toolCall(await loadRunRow(turn), "plugin.phd_application.mail_fact.list", { project_id: project });
  expect(privateRead instanceof OperationToolResponse ? privateRead.httpStatus : privateRead, JSON.stringify(privateRead)).toBe(200);
  // The same owner turn in a Room — with a peer, or with nobody else yet — gets the hidden 404 from the host gate.
  for (const members of [[owner, peer], [owner]]) {
    const room = await roomConversation(members);
    await db.pool.query(`UPDATE runs SET session_id=$2,visibility='space_shared' WHERE id=$1`, [turn, room.session]);
    const { gmailApplicationFactsAudienceAdmitted } = await import("../src/modules/sources/gmail/gmailApplicationUpdates.js");
    const actor = { space_id: space, run_id: turn, on_behalf_of_user_id: owner, principal: { kind: "agent" as const, id: "agent" } };
    expect(await gmailApplicationFactsAudienceAdmitted(db.pool, actor, { project_id: project })).toBe(false);
    const roomRead = await toolCall(await loadRunRow(turn), "plugin.phd_application.mail_fact.list", { project_id: project });
    expect(roomRead instanceof OperationToolResponse ? roomRead.httpStatus : 0).not.toBe(200);
  }
  // The owner reads it directly; another person never gets the owner's rows.
  expect((await app.inject({ method: "GET", url: `/api/v1/queries/plugin.phd_application.mail_fact.list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` })).statusCode).toBe(200);
});

it("never resumes an application automation through the generic digest status command: resuming is a new card", async () => {
  const { digest } = await confirmedAutomation(["interview"]);
  const status = (value: string) => app.inject({ method: "POST", url: `/api/v1/sources/gmail/digests/${digest.id}/status`, headers: { "idempotency-key": randomUUID() }, payload: { status: value } });
  expect((await status("paused")).statusCode).toBe(200);
  const resumed = await status("active");
  expect(resumed.statusCode, resumed.body).toBe(409);
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].status).toBe("paused");
});

// ---------------------------------------------------------------------------
// Regressions of the second review of ADR 0034
// ---------------------------------------------------------------------------

/** Another Agent of the Project on `hostId`, on a runtime-native profile of `runtimeKey` whose picker offers `models` (named by the runtime). */
async function nativeAgent(hostId: string, runtimeKey: string, models: string[]) {
  const other = await ownerConversation(hostId);
  await useRuntime(other.agent, other.run, runtimeKey);
  await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,ARRAY['installations',$3::text],$2::jsonb) WHERE id=$1`, [hostId, JSON.stringify([{
    id: "managed:1.0.0", version: "1.0.0", logged_in: true, health_check_protocol: "acp",
    options: { config_options: models.length ? [{ id: "model", name: "Model", category: "model", type: "select", current_value: models[0], options: models.map((value) => ({ value, name: value.toUpperCase() })) }] : [] },
  }]), runtimeKey]);
  return other;
}
const settleAs = async (runId: string, sessionId: string, status: "succeeded" | "failed", reply: string | null) => {
  await db.pool.query(`UPDATE runs SET status=$2 WHERE id=$1`, [runId, status]);
  return settleGmailDigestRun(db.pool, config, await loadRunRow(runId), reply, (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, sessionId, runId, { content, metadata: { gmail_result: true } }));
};
/** The Host thread claim and the conversation turn a settled Run releases, as its finalization does, so the next round can start. */
const releaseThread = async (runId: string) => {
  // The turn's finalization, as the chat finalizer records it once the reply (or notice) is stored.
  await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,summary,metadata_json,created_at)
    VALUES ($1,$2,$3,1000,'chat_completed','succeeded','fixture','{}'::jsonb,now()) ON CONFLICT DO NOTHING`, [randomUUID(), space, runId]);
  const settled = await loadRunRow(runId);
  if (settled.host_task_thread_id) await recordHostThreadOutcome(config, settled.host_task_thread_id, settled, false);
};
const assistantMessages = async (runId: string) => (await db.pool.query<{ content: string }>(`SELECT content FROM messages WHERE run_id=$1 AND role='assistant' ORDER BY created_at`, [runId])).rows.map((row) => row.content);

it("ADR 0037: offers exactly what the conversation's picker offers — aliases and `default` too, or the runtime's own default without a picker — and reads and settles with no proof of the answering model", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const select = (value: string) => db.pool.query(`UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1`,
    [conversation.session, JSON.stringify([{ id: "model", type: "select", value, category: "model" }])]);
  // The conversation's own picker, as the Host reports it: every value is offered, in its order, with the runtime's names.
  await advertiseModels(conversation.hostId, ["default", "opus", "sonnet[1m]", "claude-opus-5-5"]);
  await select("opus");
  const opened = (await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, {}, randomUUID())).modelResult;
  expect(opened).toMatchObject({ ok: true, execution: { preselected: { model: "opus" }, available_choices: 4, unavailable_choices: 0 } });
  const shown = (await executionOptions(String(opened.proposal_id))).json().data;
  expect(shown.configurations).toEqual([expect.objectContaining({ runtime_key: "claude_code", available: true, reason: null,
    models: ["default", "opus", "sonnet[1m]", "claude-opus-5-5"].map((model) => ({ model, name: model })) })]);
  // An alias is chosen like any other value; the card's text says how it runs and what a reported fallback does.
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: opened.proposal_id, agent_id: conversation.agent,
    runtime_profile_id: shown.configurations[0].runtime_profile_id, model: "sonnet[1m]" }));
  expect(chosen.selected).toMatchObject({ model: "sonnet[1m]" });
  expect(chosen.summary).toContain("It runs as your own conversation with that Agent runs. If its runtime reports that it answered with another model, that round stops");
  // No model option at all: the runtime's own default, as the conversation would run.
  await advertiseModels(conversation.hostId, []);
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json='[]'::jsonb WHERE session_id=$1`, [conversation.session]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  expect(drafted.modelResult).toMatchObject({ ok: true, execution: { preselected: { model: "default" }, available_choices: 1 } });
  const proposalId = String(drafted.modelResult.proposal_id);
  const card = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0].payload_json;
  expect(card.runtime_binding).toMatchObject({ pinned_model: "default", session_config: [], conversation_launch: true });
  // A card drafted before the model was frozen is still not accepted.
  const legacy = { ...card, runtime_binding: { ...card.runtime_binding } };
  delete legacy.runtime_binding.pinned_model;
  await db.pool.query(`UPDATE proposals SET payload_json=$2::jsonb WHERE id=$1`, [proposalId, JSON.stringify(legacy)]);
  expect((await accept(proposalId)).statusCode).toBe(409);
  await db.pool.query(`UPDATE proposals SET payload_json=$2::jsonb WHERE id=$1`, [proposalId, JSON.stringify(card)]);
  expect((await accept(proposalId)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  expect((await loadRunRow(runId)).contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { pinned_model: "default" } } });
  // The runtime echoes some model and no response named any: nothing is waited for, and the mail is read at once.
  const { call, tool } = await launch(conversation.run, runId, conversation.hostId, "claude-haiku-5-5");
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect((read.body as { data: { items: { id: string }[] } }).data.items.map((item) => item.id)).toEqual([mail!.id]);
  expect(await tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "no_update" })).toMatchObject({ok:true});
  expect(await settleAs(runId, digest.session_id, "succeeded", "Nothing concerned an application.")).toMatchObject({ session_id: digest.session_id });
  expect((await items(digest.id)).map((row) => row.status)).toEqual(["done"]);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE run_id=$1`, [runId])).rows[0]).toEqual({ status: "delivered", error_code: null });
  // An automation frozen without a model (before it was recorded) waits for a new card.
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding-'pinned_model',retry_not_before=NULL,next_run_at=NULL WHERE id=$1`, [digest.id]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].last_error_code).toBe("gmail_digest_runtime_changed");
});

it("ADR 0037: a non-Claude runtime-native configuration the owner's conversation can run (Codex CLI on its own login) is chosen on the card, accepted, scheduled, routed, reads mail, records a fact and settles", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const codex = await nativeAgent(conversation.hostId, "codex_cli", ["gpt-6.1", "gpt-6.1-mini"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const shown = (await executionOptions(proposalId)).json().data;
  const codexConfig = shown.configurations.find((entry: { agent_id: string }) => entry.agent_id === codex.agent);
  expect(codexConfig).toMatchObject({ runtime_key: "codex_cli", backend_mode: "runtime_native", available: true, reason: null,
    models: [{ model: "default", name: null }, { model: "gpt-6.1", name: "GPT-6.1" }, { model: "gpt-6.1-mini", name: "GPT-6.1-MINI" }] });
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: codex.agent, runtime_profile_id: codexConfig.runtime_profile_id, model: "gpt-6.1-mini" }));
  expect(chosen.selected).toEqual({ agent_id: codex.agent, runtime_profile_id: codexConfig.runtime_profile_id, model: "gpt-6.1-mini" });
  expect((await accept(proposalId, chosen.card_revision)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  expect(digest).toMatchObject({ agent_id: codex.agent, status: "active" });
  expect(digest.runtime_binding).toMatchObject({ runtime_key: "codex_cli", backend_mode: "runtime_native", pinned_model: "gpt-6.1-mini", conversation_launch: true,
    session_config: [{ id: "model", type: "select", value: "gpt-6.1-mini", category: "model" }] });
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  const delivery = await runningDelivery(digest.id);
  const queued = await loadRunRow(delivery.run_id);
  // Queued as the owner's conversation queues a turn: the profile, the model option applied strictly, no isolated launch.
  expect(queued.contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { kind: "application", pinned_model: "gpt-6.1-mini" } } });
  expect(JSON.stringify(queued.contract_snapshot_json)).not.toContain("model_channel");
  expect((queued.model_override_json as Record<string, unknown>).acp_session_config).toEqual([{ id: "model", type: "select", value: "gpt-6.1-mini", category: "model" }]);
  expect(await new PgRouteDecisionRepository(db.pool).routeRun(queued)).toMatchObject({ runtime_profile_id: codexConfig.runtime_profile_id, runtime_key: "codex_cli" });
  // Codex echoes its option only; nothing proves the answering model, and nothing needs to.
  const { call } = await launch(null, delivery.run_id, conversation.hostId, "gpt-6.1-mini");
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  const fact = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect: { kind: "status", status: "interview" } });
  expect(fact.httpStatus, JSON.stringify(fact.body)).toBe(200);
  expect((await appRow(eth)).status).toBe("interview");
  expect(await settleAs(delivery.run_id, digest.session_id, "succeeded", "Recorded an interview at ETH Zurich.")).toMatchObject({ content: "Recorded an interview at ETH Zurich." });
  expect((await items(digest.id)).map((row) => row.status)).toEqual(["done"]);
});

it("ADR 0037: the owner switches the model on a new card; once accepted, the next round runs on the new choice and the earlier round's Run reads nothing more", async () => {
  const { connectionId, run, hostId, digest, proposalId } = await confirmedAutomation(["interview"]);
  await db.pool.query("UPDATE gmail_digests SET runtime_binding=runtime_binding-'sent_from' WHERE id=$1",[digest.id]);
  const card = async (id:unknown) => (await db.pool.query("SELECT payload_json,summary FROM proposals WHERE id=$1",[id])).rows[0];
  const combined = await proposeGmailSetup(db.pool,config,run,space,{application_updates:{change_execution:true}},randomUUID());
  expect((await card(combined.modelResult.proposal_id)).payload_json.parts[0].include_sent).toBeUndefined();
  const effects = await proposeGmailApplicationUpdates(db.pool,config,run,space,{effects:["contact"]},randomUUID());
  expect((await card(effects.modelResult.proposal_id)).payload_json.include_sent).toBeUndefined();
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const earlier = await runningDelivery(digest.id);
  const { call: earlierCall } = await launch(run, earlier.run_id, hostId);
  const changed = await proposeGmailApplicationUpdates(db.pool, config, run, space, { change_execution:true }, randomUUID());
  const changeId = String(changed.modelResult.proposal_id);
  const shown = (await executionOptions(changeId)).json().data;
  expect(shown.selected).toMatchObject({ model: "synthetic-model-a" });
  const switched = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: changeId, agent_id: shown.selected.agent_id,
    runtime_profile_id: shown.selected.runtime_profile_id, model: "synthetic-model-b" }));
  // Until it is accepted nothing changes: the earlier round still reads on the earlier choice.
  expect((await earlierCall("source.gmail.digest.read", {})).httpStatus).toBe(200);
  expect((await accept(changeId, switched.card_revision)).statusCode).toBe(200);
  const now = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(now).toMatchObject({ proposal_id: changeId, status: "active" });
  expect(now.runtime_binding).toMatchObject({ pinned_model: "synthetic-model-b", session_config: [{ id: "model", value: "synthetic-model-b" }] });
  expect(now.effects).toEqual(["interview"]);
  expect(now.runtime_binding.sent_from).toBeUndefined();
  expect((await card(changeId)).summary).not.toContain("inbox or sent");
  expect(proposalId).not.toBe(changeId);
  // The earlier round ended with the rule: its Run reads nothing more and counts no attempt.
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [earlier.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await earlierCall("source.gmail.digest.read", {})).httpStatus).not.toBe(200);
  await db.pool.query(`UPDATE runs SET status='cancelled' WHERE id=$1`, [earlier.run_id]);
  await releaseThread(earlier.run_id);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const next = await runningDelivery(digest.id);
  const queued = await loadRunRow(next.run_id);
  expect(queued.contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { rule_version: changeId, pinned_model: "synthetic-model-b" } } });
  expect((queued.model_override_json as Record<string, unknown>).acp_session_config).toEqual([{ id: "model", type: "select", value: "synthetic-model-b", category: "model" }]);
  const { call } = await launch(run, next.run_id, hostId, "synthetic-model-b");
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  expect((await items(digest.id)).every((row) => row.attempts === 0)).toBe(true);
});

it("ADR 0037: only the runtime's explicit fallback report stops a round — later reads, facts and flags are refused, nothing of the round is posted, and the owner gets one notice that what was handed out stays", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview", "rejected"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const oxford = await application("Oxford", "DPhil in Statistics");
  const [first, second] = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  // The runtime echoes and reports another model id than the one chosen: no explicit report, so no fallback.
  const { call, tool, fallBack } = await launch(run, delivery.run_id, hostId, "synthetic-model-z");
  await db.pool.query(`UPDATE runs SET model_override_json=model_override_json||'{"runtime_reported_model":"synthetic-model-z"}'::jsonb WHERE id=$1`, [delivery.run_id]);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (applicationId: string, message: { id: string; at: number }, status: string) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: applicationId,
    expected_revision: (await appRow(applicationId)).revision, source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status } });
  const recorded = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: first!.id, received_at: iso(first!.at) }, effect: { kind: "status", status: "interview" } });
  expect(recorded.httpStatus, JSON.stringify(recorded.body)).toBe(200);
  // Then the runtime reports a fallback — after mail was handed out and one fact recorded.
  await fallBack();
  const refused = await call("source.gmail.digest.read", {});
  expect(refused.httpStatus).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("gmail_digest_model_fallback");
  expect((await apply(oxford, second!, "rejected")).httpStatus).toBe(404);
  expect((await appRow(oxford)).status).not.toBe("rejected");
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: second!.id, reason: "unclear_fact" }))).toContain("gmail_digest_unavailable");
  // A second report keeps the first.
  await fallBack("Model fallback", "later");
  expect((await loadRunRow(delivery.run_id)).model_override_json).toMatchObject({ runtime_model_fallback: { title: "Model rerouted" } });
  // Settled: the Agent's reply is not posted; one notice is, in the owner's private execution conversation.
  const notice = await settleAs(delivery.run_id, digest.session_id, "succeeded", "Recorded an interview at ETH Zurich.");
  expect(notice?.content).toContain("Automatic application updates stopped this round");
  expect(notice?.content).toContain("2 messages had already been given to the Agent before the report. Rainver cannot take back what was handed out");
  expect(await assistantMessages(delivery.run_id)).toEqual([notice!.content]);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [delivery.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_model_fallback" });
  // What was recorded before the report stays; the mail waits for the next round with no attempt counted.
  expect((await appRow(eth)).status).toBe("interview");
  expect((await items(digest.id)).map((row) => [row.status, row.attempts])).toEqual([["pending", 0], ["pending", 0]]);
  expect((await db.pool.query(`SELECT failure_count,last_error_code,status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ failure_count: 1, last_error_code: "gmail_digest_model_fallback", status: "active" });
  // Settling again (the finalizer retries until the turn is published) returns the same one notice and changes nothing.
  expect((await settleAs(delivery.run_id, digest.session_id, "succeeded", "Recorded an interview at ETH Zurich."))?.id).toBe(notice!.id);
  expect(await assistantMessages(delivery.run_id)).toHaveLength(1);
  expect((await db.pool.query(`SELECT failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].failure_count).toBe(1);
  // A retry that can no longer read the report (a restarted process whose Run-row write had failed) still returns that
  // notice: the delivery's own code is the durable record that the round stopped.
  const reported = (await loadRunRow(delivery.run_id)).model_override_json;
  await db.pool.query(`UPDATE runs SET model_override_json=model_override_json - 'runtime_model_fallback' WHERE id=$1`, [delivery.run_id]);
  expect((await settleAs(delivery.run_id, digest.session_id, "succeeded", "Recorded an interview at ETH Zurich."))?.id).toBe(notice!.id);
  expect(await assistantMessages(delivery.run_id)).toHaveLength(1);
  expect((await db.pool.query(`SELECT failure_count,status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ failure_count: 1, status: "active" });
  await db.pool.query(`UPDATE runs SET model_override_json=$2::jsonb WHERE id=$1`, [delivery.run_id, JSON.stringify(reported)]);
  await releaseThread(delivery.run_id);
  // The next round runs on the chosen configuration again; three reported fallbacks in a row pause the automation.
  for (const round of [2, 3]) {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    const startedAgain = await startGmailDigestDelivery(db.pool, config, digest.id);
    expect(startedAgain, JSON.stringify((await db.pool.query(`SELECT last_error_code,retry_not_before,status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])).toBe("started");
    const again = await runningDelivery(digest.id);
    const next = await launch(run, again.run_id, hostId);
    await next.fallBack();
    const text = (await settleAs(again.run_id, digest.session_id, "succeeded", "done"))?.content ?? "";
    await releaseThread(again.run_id);
    expect(text, String(round)).toContain("No mail had been given to the Agent before the report.");
    if (round === 3) expect(text).toContain("This happened three rounds in a row, so the automation is paused.");
  }
  expect((await db.pool.query(`SELECT failure_count,status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ failure_count: 3, status: "paused" });
});

it("ADR 0037: earlier authorizations are kept, never widened — a ModelProvider automation confirmed to run isolated pauses for a new card, its isolated Runs read nothing, and an old card is chosen again before it is accepted", async () => {
  const { connectionId, run, digest, session } = await confirmedAutomation(["interview"]);
  const provider = randomUUID();
  await db.pool.query(`INSERT INTO model_providers (id,space_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at) VALUES ($1,$2,'Synthetic','openai_compatible','https://models.example/v1','synthetic-provider-default',true,'{}'::jsonb,'{}'::jsonb,now(),now())`, [provider, space]);
  // An automation confirmed on a ModelProvider configuration while such a configuration launched only isolated to its lease.
  const legacyBinding = { ...digest.runtime_binding, backend_mode: "model_provider", model_provider_id: provider, model_name: "synthetic-provider-a", session_config: [], pinned_model: "synthetic-provider-a" };
  delete legacyBinding.conversation_launch;
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=$2::jsonb WHERE id=$1`, [digest.id, JSON.stringify(legacyBinding)]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ status: "paused", last_error_code: "gmail_digest_launch_reconfirm_required" });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [digest.id])).rows[0].n).toBe(0);
  // The generic resume never widens it: only a new card does.
  expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/digests/${digest.id}/status`, headers: { "idempotency-key": randomUUID() }, payload: { status: "active" } })).statusCode).toBe(409);
  // A Run started for an isolated launch (its contract says so) is of an earlier rule: it reads nothing and is ended.
  await db.pool.query(`UPDATE gmail_digests SET status='active',runtime_binding=$2::jsonb,last_error_code=NULL WHERE id=$1`, [digest.id, JSON.stringify(digest.runtime_binding)]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const isolatedRound = await runningDelivery(digest.id);
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json,'{workflow_input_json,gmail_digest,model_channel}','"required"') WHERE id=$1`, [isolatedRound.run_id]);
  // Its claim is refused as a rule change, so it never launches or reads; the next start ends it without an attempt.
  expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(await loadRunRow(isolatedRound.run_id)))
    .toMatchObject({ allowed: false, error_code: "gmail_digest_rule_changed" });
  expect(await readLogs(isolatedRound.run_id)).toBe(0);
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [isolatedRound.run_id]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused' WHERE id=$1`, [digest.id]);
  await startDueGmailDigests(db.pool, config, 20, connectionId);
  await db.pool.query(`UPDATE gmail_digests SET status='active' WHERE id=$1`, [digest.id]);
  await startGmailDigestDelivery(db.pool, config, digest.id);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [isolatedRound.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await items(digest.id)).every((row) => row.attempts === 0)).toBe(true);
  // A pending card that froze a ModelProvider configuration as isolated shows no saved choice and is not accepted on it.
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview"] }, randomUUID());
  const cardId = String(drafted.modelResult.proposal_id);
  const card = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [cardId])).rows[0].payload_json;
  await db.pool.query(`UPDATE proposals SET payload_json=$2::jsonb WHERE id=$1`, [cardId, JSON.stringify({ ...card, runtime_binding: legacyBinding })]);
  expect((await executionOptions(cardId)).json().data.selected).toBeNull();
  const stale = await accept(cardId);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable" } });
  // Chosen again on the card, it says how it runs now; accepted, it changes the same automation in place.
  const rechosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: cardId, agent_id: card.agent_id,
    runtime_profile_id: card.runtime_binding.runtime_profile_id, model: "synthetic-model-a" }));
  expect(rechosen.summary).toContain("It runs as your own conversation with that Agent runs.");
  expect((await accept(cardId, rechosen.card_revision)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT id,status,runtime_binding->>'conversation_launch' AS conversation_launch FROM gmail_digests WHERE proposal_id=$1`, [cardId])).rows[0])
    .toEqual({ id: digest.id, status: "active", conversation_launch: "true" });
  void session;
});

it("ADR 0037 review: an earlier authorization with no new confirmation — ModelProvider or runtime-native — never claims, reads, records or settles, even a queued or running round whose contract names no isolated channel", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [mail] = await newMail(connectionId, digest.id, 1);
  // A round started under the card in force, still queued: its contract names no model channel.
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const running = await runningDelivery(digest.id);
  expect(JSON.stringify((await loadRunRow(running.run_id)).contract_snapshot_json)).not.toContain("model_channel");
  // The automation as confirmed before cards said how it launches: a ModelProvider isolated to its lease (no
  // `conversation_launch`), whose Runs predate the contract's channel field.
  const provider = randomUUID();
  await db.pool.query(`INSERT INTO model_providers (id,space_id,name,provider_type,base_url,default_model,enabled,capabilities_json,config_json,created_at,updated_at) VALUES ($1,$2,'Synthetic','openai_compatible','https://models.example/v1','synthetic-model-a',true,'{}'::jsonb,'{}'::jsonb,now(),now())`, [provider, space]);
  const providerLegacy = { ...digest.runtime_binding, backend_mode: "model_provider", model_provider_id: provider, model_name: "synthetic-model-a", session_config: [] };
  delete providerLegacy.conversation_launch;
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=$2::jsonb WHERE id=$1`, [digest.id, JSON.stringify(providerLegacy)]);
  // Queued, it is never claimed or started: refused as a rule change.
  expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(await loadRunRow(running.run_id))).toMatchObject({ allowed: false, error_code: "gmail_digest_rule_changed" });
  expect(await new PgRunRepository(db.pool, config).markRunRunning({ run_id: running.run_id, space_id: space, started_at: new Date().toISOString() })).toBeNull();
  // Running — claimed before the upgrade — it reads, records and flags nothing.
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=$2::jsonb WHERE id=$1`, [digest.id, JSON.stringify(digest.runtime_binding)]);
  const { call, tool } = await launch(run, running.run_id, hostId);
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=$2::jsonb WHERE id=$1`, [digest.id, JSON.stringify(providerLegacy)]);
  expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(await loadRunRow(running.run_id))).toMatchObject({ allowed: false, error_code: "gmail_digest_rule_changed" });
  expect((await call("source.gmail.digest.read", {})).httpStatus).not.toBe(200);
  expect(await readLogs(running.run_id)).toBe(0);
  expect((await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect: { kind: "status", status: "interview" } })).httpStatus).not.toBe(200);
  expect((await appRow(eth)).status).not.toBe("interview");
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "unclear_fact" }))).toContain("gmail_digest_unavailable");
  // Settled as a rule change: nothing posted, no attempt counted, the automation's count and schedule untouched.
  expect(await settleAs(running.run_id, digest.session_id, "succeeded", "Recorded an interview.")).toBeNull();
  expect(await assistantMessages(running.run_id)).toEqual([]);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [running.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await items(digest.id)).map((row) => [row.status, row.attempts])).toEqual([["pending", 0]]);
  await releaseThread(running.run_id);
  // The next start pauses it for a new card instead of running it on the wider commitment.
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT status,last_error_code,failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ status: "paused", last_error_code: "gmail_digest_launch_reconfirm_required", failure_count: 0 });
  // A runtime-native automation confirmed while its mail was released only on proof of the answering model is no
  // narrower: it pauses the same way, and its pending card is chosen again before it is accepted.
  const nativeLegacy = { ...digest.runtime_binding };
  delete nativeLegacy.conversation_launch;
  await db.pool.query(`UPDATE gmail_digests SET status='active',last_error_code=NULL,runtime_binding=$2::jsonb WHERE id=$1`, [digest.id, JSON.stringify(nativeLegacy)]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ status: "paused", last_error_code: "gmail_digest_launch_reconfirm_required" });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digest.id])).rows[0].n).toBe(0);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview"] }, randomUUID());
  const cardId = String(drafted.modelResult.proposal_id);
  const card = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [cardId])).rows[0].payload_json;
  await db.pool.query(`UPDATE proposals SET payload_json=$2::jsonb WHERE id=$1`, [cardId, JSON.stringify({ ...card, runtime_binding: nativeLegacy })]);
  expect((await executionOptions(cardId)).json().data.selected).toBeNull();
  expect((await accept(cardId)).json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable" } });
  const rechosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: cardId, agent_id: card.agent_id,
    runtime_profile_id: card.runtime_binding.runtime_profile_id, model: "synthetic-model-a" }));
  expect((await accept(cardId, rechosen.card_revision)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT status,runtime_binding->>'conversation_launch' AS conversation_launch FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ status: "active", conversation_launch: "true" });
});

/**
 * A Host whose runtime answers ACP as `claude-agent-acp` does: a session keeps its current model, `session/resume`
 * reports it, `set_config_option` switches it. `fallBackTo` makes the next prompt report the runtime's own refusal
 * fallback notice and leave the session on that model, as the pinned adapter says it does.
 */
class AcpHost implements HostFrameSink {
  sent: Record<string, unknown>[] = [];
  methods: string[] = [];
  private launchId = "";
  private runId = "";
  fallBackTo: string | null = null;
  /** `models`: the live session's picker choices, and the aliases its `set_config_option` resolves to one of them. */
  constructor(private readonly registry: HostConnectionRegistry, private readonly hostId: string, public current: string, private readonly newSession: string,
    private readonly models: { choices: string[]; aliases?: Record<string, string> } = { choices: ["synthetic-model-a", "synthetic-model-b"] }) {}
  send(frame: Record<string, unknown>) {
    this.sent.push(frame);
    const later = (work: () => void) => setTimeout(work, 0);
    if (frame.type === "launch") {
      this.launchId = String(frame.launch_id); this.runId = String(frame.run_id);
      later(() => this.registry.receiveLaunched(this.hostId, this.runId, this.launchId));
      return;
    }
    // A runtime exits when its stdin closes (the controller closes it when it stops, e.g. on a held model switch).
    if (frame.type === "terminate" || frame.type === "stdin_close") { later(() => this.registry.receiveComplete(this.hostId, this.runId, { exit_code: 0, timed_out: false, error: null }, this.launchId)); return; }
    if (frame.type !== "stdin") return;
    for (const line of String(frame.value).split("\n").filter(Boolean)) {
      const message = JSON.parse(line) as { id?: number; method?: string; params?: Record<string, unknown> };
      if (!message.method || message.id === undefined) continue;
      this.methods.push(message.method === "session/set_config_option" ? `set_config_option:${String(message.params?.value)}` : message.method);
      const out = (payload: Record<string, unknown>) => this.registry.receiveOutput(this.hostId, this.runId, `${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`, this.launchId);
      const options = () => [{ id: "model", name: "Model", category: "model", type: "select", currentValue: this.current,
        options: this.models.choices.map((value) => ({ value, name: value })) }];
      const sessionId = String(message.params?.sessionId ?? this.newSession);
      later(() => {
        if (message.method === "initialize") out({ id: message.id, result: { protocolVersion: 1 } });
        else if (message.method === "session/new") out({ id: message.id, result: { sessionId: this.newSession, configOptions: options() } });
        else if (message.method === "session/resume") out({ id: message.id, result: { sessionId, configOptions: options() } });
        else if (message.method === "session/set_config_option") {
          this.current = this.models.aliases?.[String(message.params?.value)] ?? String(message.params?.value);
          out({ id: message.id, result: { configOptions: options() } });
        }
        else if (message.method === "session/prompt") {
          if (this.fallBackTo) {
            out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "notice", severity: "warning",
              title: `${this.current} declined this request (cyber); retried with ${this.fallBackTo}. The session will continue on ${this.fallBackTo}.` } } });
            this.current = this.fallBackTo; this.fallBackTo = null;
          }
          out({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Nothing concerned an application." } } } });
          out({ id: message.id, result: { stopReason: "end_turn" } });
          setTimeout(() => this.registry.receiveComplete(this.hostId, this.runId, { exit_code: 0, timed_out: false, error: null }, this.launchId), 5);
        }
      });
    }
  }
  close() {}
}

/** The automation's execution-conversation thread: its current vendor session and those retired. */
const executionThread = async (digest: { session_id: string; agent_id: string }) => (await db.pool.query(
  `SELECT vendor_session_id,retired_vendor_session_ids FROM host_threads WHERE session_id=$1 AND agent_id=$2`, [digest.session_id, digest.agent_id])).rows[0];
/** The last settled context occupancy of that thread, as the launch's switch rule reads it (`canSwitchRetainedSessionModel`). */
const executionOccupancy = (digest: { session_id: string; agent_id: string }, tokens: number) => db.pool.query(
  `UPDATE host_threads SET context_tokens=$3,context_window_tokens=200000 WHERE session_id=$1 AND agent_id=$2`, [digest.session_id, digest.agent_id, tokens]);
/**
 * One automation round through the real Host adapter (`executeRemoteHostCliAdapter`) against `AcpHost`, with the
 * production fallback recording, settled and released as the finalizer does.
 */
async function hostAdapterRound(digest: { id: string; session_id: string }, hostId: string, current: string, newSession: string,
  fallBackTo: string | null = null, models?: ConstructorParameters<typeof AcpHost>[4], refusedSwitch?: "current" | "legacy") {
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL,failure_count=0 WHERE id=$1`, [digest.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  await new PgRouteDecisionRepository(db.pool).routeRun(await loadRunRow(runId));
  expect(await new PgRunRepository(db.pool, config).markRunRunning({ run_id: runId, space_id: space, started_at: new Date().toISOString() })).not.toBeNull();
  const queuedRun = await loadRunRow(runId);
  const resume = hostThreadDispatchInputs(queuedRun).resume_session_id;
  const registry = new HostConnectionRegistry();
  const host = new AcpHost(registry, hostId, current, newSession, models);
  host.fallBackTo = fallBackTo;
  registry.registerConnection(hostId, host);
  const result = await executeRemoteHostCliAdapter({ run: queuedRun, prompt: "Check the mail.", model: null, resume_session_id: resume }, hostId, null,
    { connectionRegistry: registry, config, db: db.pool, bindings: { ...NO_PROVIDER_BINDINGS, observeModelFallback: (input) => recordRuntimeModelFallback(db.pool, input) } });
  expect(result.success, JSON.stringify(result).slice(0, 800)).toBe(!refusedSwitch);
  if (refusedSwitch) {
    expect(result.error_code).toBe(RETAINED_MODEL_HANDOFF_REQUIRED);
    await db.pool.query(`UPDATE runs SET error_message=$2,error_json=jsonb_build_object('error_code',$3::text) WHERE id=$1`,
      [runId, result.error_message, refusedSwitch === "legacy" ? "runtime_nonzero_exit" : result.error_code]);
  }
  await db.pool.query(`UPDATE runs SET output_json=$2::jsonb WHERE id=$1`,
    [runId, JSON.stringify({ schema_version: "run_output.v1", result: { external_session_id: (result.output_json as { external_session_id?: unknown } | undefined)?.external_session_id ?? null } })]);
  const settled = await settleAs(runId, digest.session_id, refusedSwitch ? "failed" : "succeeded", result.output_text || null);
  await releaseThread(runId);
  return { runId, resume, settled, methods: host.methods };
}

it.each(["current", "legacy"] as const)("reopens after a %s pre-prompt model refusal whose request already named the confirmed model", async (format) => {
  const { connectionId, hostId, digest } = await confirmedAutomation(["submission_received"]);
  const [mail] = await newMail(connectionId, digest.id, 1);
  await hostAdapterRound(digest, hostId, "synthetic-model-a", "vendor-first");
  await executionOccupancy(digest, 31_000);
  const failed = await hostAdapterRound(digest, hostId, "synthetic-model-b", "vendor-unused", null, undefined, format);
  expect(failed.resume).toBe("vendor-first");
  expect(failed.methods).toEqual(["initialize", "session/resume"]);
  expect(await executionThread(digest)).toMatchObject({ vendor_session_id: "vendor-first" });
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ last_error_code: "gmail_digest_model_handoff_required" });
  expect(await items(digest.id)).toEqual([expect.objectContaining({ google_message_id: mail!.id, status: "pending", attempts: 0 })]);

  const retry = await hostAdapterRound(digest, hostId, "synthetic-model-b", "vendor-recovered");
  expect(retry.resume).toBeNull();
  expect(retry.methods).toEqual(["initialize", "session/new", "set_config_option:synthetic-model-a", "session/prompt"]);
  expect(await executionThread(digest)).toEqual({ vendor_session_id: "vendor-recovered", retired_vendor_session_ids: ["vendor-first"] });
});

it("recovers mail missed during a failed pause even after the shared Gmail cursor and an earlier card moved on", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["submission_received"]);
  const applicationId = await application("Test College", "Engineering CDT");
  const started = new Date(digest.covered_until).getTime();
  const old = deliver({ at: started - 2000 });
  const first = deliver({ at: started + 1 });
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 1 });
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const initial = await runningDelivery(digest.id);
  const firstRun = await launch(run, initial.run_id, hostId);
  expect((await firstRun.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  await firstRun.tool("source.gmail.application_updates.flag", { message_id: first.id, reason: "no_update" });
  expect(await settleAs(initial.run_id, digest.session_id, "succeeded", "Checked the first message.")).not.toBeNull();
  await releaseThread(initial.run_id);
  const pending = deliver();
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 1 });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
    const failed = await runningDelivery(digest.id);
    expect(await settleAs(failed.run_id, digest.session_id, "failed", null)).toBeNull();
    await releaseThread(failed.run_id);
  }
  expect((await db.pool.query(`SELECT status,failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ status: "paused", failure_count: 3 });
  const monitorId = randomUUID();
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',$5,0,now(),now())`, [monitorId, space, owner, connectionId, iso(started)]);
  const receipt = deliver({ subject: "Application received: Engineering CDT" });
  const unmatched = deliver({ subject: "Application received: unrelated PhD programme", at: receipt.at + 1 });
  const cursor = async () => (await db.pool.query(`SELECT history_id,state,record_history_id,record_offset FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 2 });
  const sharedCursor = await cursor();
  expect(sharedCursor.history_id).toBe(String(google.historyId));
  expect((await items(digest.id)).map((row) => row.google_message_id)).toEqual([first.id, pending.id]);
  // A prior release could already have confirmed the card again and moved the
  // coverage start past the missed messages, without replacing the consent.
  await db.pool.query(`UPDATE gmail_digests SET covered_until=$2 WHERE id=$1`, [digest.id, iso(unmatched.at + 1)]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["submission_received"] }, randomUUID());
  const cardId = String(drafted.modelResult.proposal_id);
  const card = (await db.pool.query(`SELECT summary,payload_json FROM proposals WHERE id=$1`, [cardId])).rows[0];
  expect(card.summary).toContain("up to 7 days and up to 40 recent messages");
  expect(card.payload_json).toMatchObject({ recover_failed_delivery: true });
  expect((await accept(cardId)).statusCode).toBe(200);
  const digestState = async () => (await db.pool.query(`SELECT grant_id,mail_recovery_after,mail_recovery_partial FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(await digestState()).toMatchObject({ grant_id: digest.grant_id, mail_recovery_after: expect.any(Date) });
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(0);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 2, applicationRecoveryCompleted: true });
  expect(await digestState()).toEqual({ grant_id: digest.grant_id, mail_recovery_after: null, mail_recovery_partial: false });
  expect(await cursor()).toEqual(sharedCursor);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 0 });
  expect((await items(digest.id)).map((row) => row.google_message_id)).toEqual([first.id, pending.id, receipt.id, unmatched.id]);
  expect((await items(digest.id)).some((row) => row.google_message_id === old.id)).toBe(false);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  const finishing = await runningDelivery(digest.id);
  const { call, tool } = await launch(run, finishing.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).body).toMatchObject({ data: { items: [
    expect.objectContaining({ id: pending.id }), expect.objectContaining({ id: receipt.id }), expect.objectContaining({ id: unmatched.id }),
  ] } });
  const fact = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: applicationId,
    expected_revision: (await appRow(applicationId)).revision, source: { kind: "gmail", message_id: receipt.id, received_at: iso(receipt.at) },
    effect: { kind: "submission_received" } });
  expect(fact.httpStatus, JSON.stringify(fact.body)).toBe(200);
  expect(await appRow(applicationId)).toMatchObject({ status: "submitted" });
  expect(await tool("source.gmail.application_updates.flag", { message_id: unmatched.id, reason: "no_matching_application" }))
    .toMatchObject({ ok: true, status: "review" });
  await tool("source.gmail.application_updates.flag", { message_id: pending.id, reason: "no_update" });
  expect(await settleAs(finishing.run_id, digest.session_id, "succeeded", "Recorded the receipt and kept the other for review.")).not.toBeNull();
  expect((await items(digest.id)).map((row) => row.status)).toEqual(["done", "done", "done", "review"]);
});

it.each(["manual pause", "revoked consent"])("does not backfill a failed rule after %s", async (boundary) => {
  const { connectionId, run, digest } = await confirmedAutomation(["submission_received"]);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  await db.pool.query(`UPDATE gmail_digests SET status='paused',failure_count=3,last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  if (boundary === "manual pause") {
    expect((await setGmailApplicationUpdatesStatus(db.pool, run, space, { digest_id: digest.id, status: "paused" }, config)).modelResult)
      .toMatchObject({ ok: true, status: "paused" });
  } else {
    await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now(),revoked_by_user_id=$2 WHERE id=$1`, [digest.grant_id, owner]);
  }
  deliver();
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  // A paused rule is changed in place; one whose permission the owner revoked reads as ended, and the card sets up a new
  // automation beside it (ADR 0039 §3) — the revoked one is left as it is, never revived.
  const target = boundary === "manual pause" ? digest.id
    : (await db.pool.query(`SELECT id FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0].id;
  expect(target === digest.id).toBe(boundary === "manual pause");
  const resumed = (await db.pool.query(`SELECT status,grant_id,mail_recovery_after FROM gmail_digests WHERE id=$1`, [target])).rows[0];
  expect(resumed).toMatchObject({ status: "active", mail_recovery_after: null });
  expect(resumed.grant_id === digest.grant_id).toBe(boundary === "manual pause");
  if (boundary !== "manual pause") expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].status).toBe("paused");
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 0 });
  expect(await items(target)).toEqual([]);
});

it("recovers 40 missed messages in parts under a low quota, taking turns with the mailbox's own checks, without a duplicate or another listing", async () => {
  const { connectionId, run, digest } = await confirmedAutomation(["submission_received"]);
  await syncGmailMailbox(config, db.pool, connectionId);
  // Another rule keeps the mailbox checked, so its cursor has passed everything the failed rule misses.
  const monitorId = randomUUID();
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now()-interval '1 day',0,now(),now())`, [monitorId, space, owner, connectionId]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',failure_count=3,last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  const missed = Array.from({ length: 40 }, (_, index) => deliver({ at: new Date(digest.covered_until).getTime() + 10 + index }));
  const minuteLeft = async (left: number) => {
    await db.pool.query(`DELETE FROM source_request_quota_state`);
    await db.pool.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=NULL`);
    await db.pool.query(`INSERT INTO source_request_quota_state (group_key,windows_json) VALUES ($1,jsonb_build_object('minute',jsonb_build_object('limit',50,'used',50-$2::int,'reset',(floor(extract(epoch FROM clock_timestamp())/60)+1)::bigint*60000)))`, [gmailSyncQuotaKey("1001"), left]);
  };
  await minuteLeft(50);
  await syncGmailMailbox(config, db.pool, connectionId);
  expect(await items(digest.id)).toEqual([]);
  const card = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  const state = async () => (await db.pool.query(`SELECT mail_recovery_after,mail_recovery_message_ids,mail_recovery_partial FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  const matched = async () => (await db.pool.query(`SELECT google_message_id FROM gmail_monitor_matches WHERE rule_id=$1`, [monitorId])).rows.map((row) => row.google_message_id);
  google.calls = [];
  await minuteLeft(1);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toEqual({ status: "waiting" });
  expect(google.calls).toEqual([]);
  await minuteLeft(12);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", newMatches: 11, more: true });
  const listed = (await state()).mail_recovery_message_ids;
  expect(listed).toHaveLength(29);
  // New mail for the other rule is found in the very next sync, not after the recovery; the digest takes it in too.
  const fresh = deliver();
  await minuteLeft(12);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", more: true });
  expect(await matched()).toContain(fresh.id);
  expect((await state()).mail_recovery_message_ids).toEqual(listed);
  // No processing round starts on half of a recovery.
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(0);
  let completed = false;
  for (let minute = 0; minute < 12 && !completed; minute += 1) {
    await minuteLeft(12);
    const outcome = await syncGmailMailbox(config, db.pool, connectionId);
    expect(outcome).toMatchObject({ status: "synced" });
    completed = outcome.status === "synced" && outcome.applicationRecoveryCompleted === true;
  }
  expect(completed).toBe(true);
  expect(await state()).toEqual({ mail_recovery_after: null, mail_recovery_message_ids: null, mail_recovery_partial: false });
  expect((await items(digest.id)).map((row) => row.google_message_id).sort()).toEqual([...missed, fresh].map((mail) => mail.id).sort());
  const paths = google.calls.map(({ url }) => new URL(url).pathname);
  expect(paths.filter((path) => path.endsWith("/messages"))).toHaveLength(1);
  for (const mail of missed) expect(paths.filter((path) => path.endsWith(`/messages/${mail.id}`))).toHaveLength(1);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
});

it.each(["manual pause", "resume after one", "end", "lost consent", "Agent reads turned off", "disconnect"])("leaves nothing of an unfinished recovery behind after %s", async (boundary) => {
  const { connectionId, digest } = await confirmedAutomation(["submission_received"]);
  const recovery = async () => (await db.pool.query(`SELECT status,mail_recovery_after,mail_recovery_message_ids FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  if (boundary === "resume after one") await ok(action("source.gmail.digest.set_status", { digest_id: digest.id, status: "paused" }));
  await db.pool.query(`UPDATE gmail_digests SET mail_recovery_after=now()-interval '1 hour',mail_recovery_message_ids='["18c0ffee"]'::jsonb WHERE id=$1`, [digest.id]);
  if (boundary === "manual pause") await ok(action("source.gmail.digest.set_status", { digest_id: digest.id, status: "paused" }));
  else if (boundary === "resume after one") await withTransaction(db.pool, (tx) => resumeApplicationDigestIn(tx, { spaceId: space, userId: owner }, digest.id));
  else if (boundary === "end") await ok(action("source.gmail.digest.end", { digest_id: digest.id }));
  else if (boundary === "lost consent") {
    await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now() WHERE id=$1`, [digest.grant_id]);
    expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("ended");
  } else if (boundary === "disconnect") {
    expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${connectionId}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  } else await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  expect(await recovery()).toEqual({ status: boundary === "manual pause" ? "paused" : boundary === "resume after one" ? "active" : "ended", mail_recovery_after: null, mail_recovery_message_ids: null });
});

it.each(["model", "Agent"])("another %s for the mailbox's only rule leaves its health clock, cursor and push proof alone; a pause and a new card start them over", async (choice) => {
  await withPush();
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await runSyncJobs();
  await googlePush();
  await db.pool.query(`UPDATE gmail_mailbox_sync_states SET monitoring_since=now()-interval '3 hours',watch_checked_at=now()-interval '2 hours',last_push_at=now()-interval '1 hour',
    failure_count=4,last_error_code='gmail_upstream_error',last_success_at=now()-interval '1 hour'`);
  const other = choice === "Agent" ? await ownerConversation(hostId) : null;
  const row = async () => (await db.pool.query(`SELECT monitoring_since,watch_checked_at,last_push_at,last_push_published_at,push_unconfirmed_since,last_success_at,history_id,state FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
  const mailbox = async () => (await app.inject({ method: "GET", url: "/api/v1/sources/gmail/monitors" })).json().sync[0];
  const recard = async (model: string) => {
    const changed = await proposeGmailApplicationUpdates(db.pool, config, run, space, { change_execution: true }, randomUUID());
    const cardId = String(changed.modelResult.proposal_id);
    const shown = (await executionOptions(cardId)).json().data;
    const chosen = other ? modelRows(shown).find((item) => item.agent_id === other.agent && item.model === model)! : { ...shown.selected, model };
    const selected = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: cardId, agent_id: chosen.agent_id, runtime_profile_id: chosen.runtime_profile_id, model }));
    const accepted = await accept(cardId, selected.card_revision);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect((await db.pool.query(`SELECT proposal_id,agent_id,status,runtime_binding->>'pinned_model' AS model FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
      .toEqual({ proposal_id: cardId, agent_id: other?.agent ?? digest.agent_id, status: "active", model });
  };
  const before = await row();
  expect(await mailbox()).toMatchObject({ mode: "delayed", push: "confirmed" });
  await recard("synthetic-model-b");
  expect(await row()).toEqual(before);
  expect(await mailbox()).toMatchObject({ mode: "delayed", push: "confirmed" });
  // Really paused: nothing was checked and pushes were ignored, so all of it starts over.
  await ok(action("source.gmail.digest.set_status", { digest_id: digest.id, status: "paused" }));
  expect((await mailbox()).mode).toBe("off");
  await recard("synthetic-model-a");
  const restarted = await row();
  expect(restarted).toMatchObject({ watch_checked_at: null, last_push_at: null, push_unconfirmed_since: null, state: "baseline" });
  expect(restarted.monitoring_since.getTime()).toBeGreaterThan(before.monitoring_since.getTime() + 2 * 3_600_000);
  expect(await mailbox()).toMatchObject({ mode: "starting", push: "starting" });
});

it("shows a partial recovery when Gmail has more messages than the bounded scan", async () => {
  const { connectionId, run, digest } = await confirmedAutomation(["submission_received"]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',failure_count=3,last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  for (let index = 0; index <= 40; index += 1) deliver({ at: new Date(digest.covered_until).getTime() + 10 + index });
  const card = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  const listDigests = () => app.inject({ method: "GET", url: "/api/v1/sources/gmail/digests" });
  expect((await listDigests()).json()).toMatchObject({ digests: [expect.objectContaining({ mail_recovery: "pending" })] });
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced", applicationRecoveryCompleted: true, newMatches: 40 });
  expect((await listDigests()).json()).toMatchObject({ digests: [expect.objectContaining({ mail_recovery: "partial" })] });
  expect(await items(digest.id)).toHaveLength(40);
});

it("stops a recovery superseded while Google returns the message list", async () => {
  const { connectionId, run, digest } = await confirmedAutomation(["submission_received"]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',failure_count=3,last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  const mail = deliver({ at: new Date(digest.covered_until).getTime() + 10 });
  const card = await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID());
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  beforeGoogle = async (url) => {
    if (!new URL(url).pathname.endsWith("/messages")) return;
    await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  };
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "superseded" });
  expect(google.calls.some(({ url }) => new URL(url).pathname.endsWith(`/messages/${mail.id}`))).toBe(false);
  expect(await items(digest.id)).toEqual([]);
  expect((await db.pool.query(`SELECT retry_not_before FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0])
    .toEqual({ retry_not_before: null });
});

it("ADR 0037 review: a switched model and a reported fallback go through the conversation's own session switch or reopen on the real Host adapter — never a retained session that holds every round", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const thread = () => executionThread(digest);
  const occupancy = (tokens: number) => executionOccupancy(digest, tokens);
  const round = (current: string, newSession: string, fallBackTo: string | null = null) => hostAdapterRound(digest, hostId, current, newSession, fallBackTo);
  await newMail(connectionId, digest.id, 1);
  // Round 1, on synthetic-model-a, opens the execution conversation's session.
  const first = await round("synthetic-model-a", "vendor-1");
  expect(first.methods).toEqual(["initialize", "session/new", "session/prompt"]);
  expect((await thread()).vendor_session_id).toBe("vendor-1");
  // The owner switches to synthetic-model-b on a new card.
  const changed = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview"] }, randomUUID());
  const changeId = String(changed.modelResult.proposal_id);
  const shown = (await executionOptions(changeId)).json().data;
  const switched = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: changeId, agent_id: shown.selected.agent_id,
    runtime_profile_id: shown.selected.runtime_profile_id, model: "synthetic-model-b" }));
  expect((await accept(changeId, switched.card_revision)).statusCode).toBe(200);
  await newMail(connectionId, digest.id, 1);
  // Round 2: the retained session is small, so it is switched in place as the conversation switches a model — and the
  // runtime reports a refusal fallback that leaves the session on synthetic-model-a.
  await occupancy(1_000);
  const second = await round("synthetic-model-a", "vendor-unused", "synthetic-model-a");
  expect(second.resume).toBe("vendor-1");
  expect(second.methods).toEqual(["initialize", "session/resume", "set_config_option:synthetic-model-b", "session/prompt"]);
  expect(second.settled?.content).toContain("Automatic application updates stopped this round");
  expect((await loadRunRow(second.runId)).model_override_json).toMatchObject({ runtime_model_fallback: { title: expect.stringContaining("retried with synthetic-model-a") } });
  expect((await thread()).vendor_session_id).toBe("vendor-1");
  // Round 3: the session stands on the fallback model and is now too full to switch in place (the launch would hold the
  // switch for a handoff, round after round): it is reopened through the owner's own reset, and the round runs on the choice.
  await occupancy(60_000);
  const third = await round("synthetic-model-a", "vendor-3");
  expect(third.resume).toBeNull();
  expect(third.methods).toEqual(["initialize", "session/new", "set_config_option:synthetic-model-b", "session/prompt"]);
  expect(await thread()).toEqual({ vendor_session_id: "vendor-3", retired_vendor_session_ids: ["vendor-1"] });
  // A round on the same model and session as the last one resumes it, full or not.
  await newMail(connectionId, digest.id, 1);
  const fourth = await round("synthetic-model-b", "vendor-unused");
  expect(fourth.resume).toBe("vendor-3");
  expect(fourth.methods).toEqual(["initialize", "session/resume", "session/prompt"]);
});

it("ADR 0037 §12: the shared session reopen and resume cover a picker alias already resolved in a full session, and a configuration without a picker after a fallback — no round fails for a handoff", async () => {
  const { run, hostId, digest, connectionId, session } = await confirmedAutomation(["interview"]);
  // The live session lists canonical ids; `alpha` and Claude's conversation default `opus` are aliases its adapter resolves.
  const models = { choices: ["synthetic-alpha-1", "synthetic-beta-1", "claude-opus-5-5"], aliases: { alpha: "synthetic-alpha-1", opus: "claude-opus-5-5" } };
  const choose = async (model: string) => {
    const changed = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview"] }, randomUUID());
    const cardId = String(changed.modelResult.proposal_id);
    const shown = (await executionOptions(cardId)).json().data;
    const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: cardId, agent_id: shown.selected?.agent_id ?? digest.agent_id,
      runtime_profile_id: shown.selected?.runtime_profile_id ?? digest.runtime_binding.runtime_profile_id, model }));
    expect((await accept(cardId, chosen.card_revision)).statusCode).toBe(200);
    return (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  };
  // The owner's conversation picker offers the alias; the card offers what it offers.
  await advertiseModels(hostId, ["alpha", "synthetic-beta-1"]);
  const onAlias = await choose("alpha");
  expect(onAlias.runtime_binding.session_config).toEqual([{ id: "model", type: "select", value: "alpha", category: "model" }]);
  await newMail(connectionId, digest.id, 1);
  const first = await hostAdapterRound(onAlias, hostId, "synthetic-beta-1", "vendor-1", null, models);
  expect(first.methods).toEqual(["initialize", "session/new", "set_config_option:alpha", "session/prompt"]);
  // The session is full now. The next round on the same alias resumes it as it stands on the alias's canonical model:
  // nothing to switch, so it is neither reopened nor held for a handoff.
  await executionOccupancy(digest, 60_000);
  await newMail(connectionId, digest.id, 1);
  const second = await hostAdapterRound(onAlias, hostId, "synthetic-alpha-1", "vendor-unused", null, models);
  expect(second.resume).toBe("vendor-1");
  expect(second.methods).toEqual(["initialize", "session/resume", "session/prompt"]);
  // The owner chooses a configuration without a picker (the runtime's own default): a change for the full session, so it
  // is reopened — and the runtime reports a fallback that leaves the new session on another model.
  await advertiseModels(hostId, []);
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json='[]'::jsonb WHERE session_id=$1`, [session]);
  const onDefault = await choose("default");
  expect(onDefault.runtime_binding.session_config).toEqual([]);
  await newMail(connectionId, digest.id, 1);
  const third = await hostAdapterRound(onDefault, hostId, "synthetic-beta-1", "vendor-3", "synthetic-beta-1", models);
  expect(third.resume).toBeNull();
  expect(third.methods).toEqual(["initialize", "session/new", "session/prompt"]);
  expect(third.settled?.content).toContain("Automatic application updates stopped this round");
  expect(await executionThread(digest)).toEqual({ vendor_session_id: "vendor-3", retired_vendor_session_ids: ["vendor-1"] });
  // A fallback report retires the full session. The new session uses the runtime default
  // without making an explicit model selection.
  await executionOccupancy(digest, 60_000);
  await newMail(connectionId, digest.id, 1);
  const fourth = await hostAdapterRound(onDefault, hostId, "synthetic-beta-1", "vendor-4", null, models);
  expect(fourth.resume).toBeNull();
  expect(fourth.methods).toEqual(["initialize", "session/new", "session/prompt"]);
  expect(fourth.settled?.content ?? "").not.toContain("stopped this round");
  expect(await executionThread(digest)).toEqual({ vendor_session_id: "vendor-4", retired_vendor_session_ids: ["vendor-1", "vendor-3"] });
  // The next round, same configuration and no report, resumes it (full or not).
  await newMail(connectionId, digest.id, 1);
  const fifth = await hostAdapterRound(onDefault, hostId, "claude-opus-5-5", "vendor-unused", null, models);
  expect(fifth.resume).toBe("vendor-4");
  expect(fifth.methods).toEqual(["initialize", "session/resume", "session/prompt"]);
});

it("ADR 0037 §11: a fallback this process receives while a release, a fact or a flag waits on SQL after its check stops that step at its commit boundary; what an earlier commit handed out stays", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview", "rejected"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  // Another transaction holding a row the step takes only after its fallback check passed.
  const hold = async (sql: string, params: unknown[]) => {
    const client = await db.pool.connect();
    await client.query("BEGIN");
    await client.query(sql, params);
    return async () => { await client.query("COMMIT"); client.release(); };
  };
  const waitingOn = (fragment: string) => until(async () => (await db.pool.query(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND position($1 in query) > 0`, [fragment])).rows[0].n > 0,
  `a statement waiting on ${fragment}`);
  const round = async () => {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    const [mail] = await newMail(connectionId, digest.id, 1);
    expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
    const delivery = await runningDelivery(digest.id);
    return { mail: mail!, delivery, ...await launch(run, delivery.run_id, hostId) };
  };
  const reported = async (runId: string) => expect((await loadRunRow(runId)).model_override_json).toMatchObject({ runtime_model_fallback: { title: "Model rerouted" } });
  const finish = async (runId: string) => { const notice = await settleAs(runId, digest.session_id, "succeeded", "done"); await releaseThread(runId); return notice?.content ?? ""; };

  // 1. The release has passed its check and waits for the delivery row; the report arrives (its Run-row write then waits
  // behind the release's Run lock). At its commit boundary the release is withheld: no mail reaches the Agent.
  const one = await round();
  const freeDelivery = await hold(`SELECT id FROM gmail_digest_deliveries WHERE id=$1 FOR UPDATE`, [one.delivery.id]);
  const reading = one.call("source.gmail.digest.read", {});
  await waitingOn("FOR UPDATE OF dl");
  const writing = one.fallBack();
  await freeDelivery();
  expect((await reading).httpStatus).not.toBe(200);
  await writing;
  await reported(one.delivery.run_id);
  expect(await readLogs(one.delivery.run_id)).toBe(0);
  expect(await auditRows(one.delivery.run_id)).toBe(0);
  expect(JSON.stringify((await one.call("source.gmail.digest.read", {})).body)).toContain("gmail_digest_model_fallback");
  expect(await finish(one.delivery.run_id)).toContain("No mail had been given to the Agent before the report.");

  // 2. The mail was released (committed: handed out). A fact has passed its check and waits for the Gmail connection; the
  // report arrives. The fact is refused at its commit boundary: the application is unchanged.
  const two = await round();
  expect((await two.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const before = await appRow(eth);
  const freeConnection = await hold(`SELECT id FROM gmail_connections WHERE id=$1 FOR UPDATE`, [connectionId]);
  const applying = two.call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: before.revision,
    source: { kind: "gmail", message_id: two.mail.id, received_at: iso(two.mail.at) }, effect: { kind: "status", status: "interview" } });
  await waitingOn("FROM gmail_connections WHERE id=$1 FOR SHARE");
  const writingTwo = two.fallBack();
  await freeConnection();
  expect((await applying).httpStatus).toBe(404);
  await writingTwo;
  await reported(two.delivery.run_id);
  expect(await appRow(eth)).toEqual(before);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_phd_application.application_mail_facts WHERE project_id=$1`, [project])).rows[0].n).toBe(0);
  // The release committed before the report: it stays, and the notice names it (this round's mail and round 1's, still waiting).
  expect(await readLogs(two.delivery.run_id)).toBe(1);
  expect(await finish(two.delivery.run_id)).toContain("2 messages had already been given to the Agent before the report");

  // 3. The same for a review flag: refused at its commit boundary, the message stays waiting.
  const three = await round();
  expect((await three.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const freeAgain = await hold(`SELECT id FROM gmail_connections WHERE id=$1 FOR UPDATE`, [connectionId]);
  const flagging = three.tool("source.gmail.application_updates.flag", { message_id: three.mail.id, reason: "unclear_fact" });
  await waitingOn("FROM gmail_connections WHERE id=$1 FOR SHARE");
  const writingThree = three.fallBack();
  await freeAgain();
  expect(JSON.stringify(await flagging)).toContain("gmail_digest_unavailable");
  await writingThree;
  await reported(three.delivery.run_id);
  expect((await items(digest.id)).find((row) => row.google_message_id === three.mail.id)).toMatchObject({ status: "pending", reason: null });
  await finish(three.delivery.run_id);
});

/**
 * A round of `providerAutomation` on the conversation's ordinary launch that reads its mail and keeps the first message
 * for review; with `fact`, it also records an interview from a second message.
 */
async function providerReviewRound(automation: { connectionId: string; hostId: string; provider: string; digest: { id: string } }, applicationId: string, fact = false) {
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [automation.digest.id]);
  const [mail, factMail] = await newMail(automation.connectionId, automation.digest.id, fact ? 2 : 1);
  expect(await startGmailDigestDelivery(db.pool, config, automation.digest.id)).toBe("started");
  const delivery = await runningDelivery(automation.digest.id);
  await new PgRouteDecisionRepository(db.pool).routeRun(await loadRunRow(delivery.run_id));
  const round = await launch(null, delivery.run_id, automation.hostId, "synthetic-provider-a");
  await recordRemoteRunBackend(db.pool, delivery.run_id, { provider_id: automation.provider, model: "synthetic-provider-a" }, space);
  const read = await round.call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(JSON.stringify(await round.tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "unclear_fact", candidate_application_ids: [applicationId] })))
    .toContain('"status":"review"');
  if (factMail) {
    const recorded = await round.call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: applicationId, expected_revision: (await appRow(applicationId)).revision,
      source: { kind: "gmail", message_id: factMail.id, received_at: iso(factMail.at) }, effect: { kind: "status", status: "interview" } });
    expect(recorded.httpStatus, JSON.stringify(recorded.body)).toBe(200);
  }
  return { mail: mail!, factMail, delivery, round };
}
/** The Run ends as failed and its settlement runs (it posts nothing); its Host thread is released for the next round. */
async function failAndSettle(runId: string) {
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [runId]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRunRow(runId), null, async () => null)).toBeNull();
  await releaseThread(runId);
}
const mailItem = async (digestId: string, id: string) => (await items(digestId)).find((row) => row.google_message_id === id);
const deliveryRow = async (id: string) => (await db.pool.query(`SELECT status,error_code,finished_at FROM gmail_digest_deliveries WHERE id=$1`, [id])).rows[0];

it("rejects a Run missing its conversation launch proof, without rewriting previously recorded review flags", async () => {
  const automation = await providerAutomation();
  const { digest } = automation;
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const item = (id: string) => mailItem(digest.id, id);
  const current = await providerReviewRound(automation, eth);
  expect((await loadRunRow(current.delivery.run_id)).contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { conversation_launch: true } } });
  await failAndSettle(current.delivery.run_id);
  expect(await item(current.mail.id)).toMatchObject({ status: "review", reason: "unclear_fact", candidate_application_ids: [eth] });
  const unproven = await providerReviewRound(automation, eth);
  const runId = unproven.delivery.run_id;
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,gmail_digest,conversation_launch}' WHERE id=$1`, [runId]);
  expect(await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(await loadRunRow(runId)))
    .toMatchObject({ allowed: false, error_code: "gmail_digest_rule_changed" });
  const before = await item(unproven.mail.id);
  await failAndSettle(runId);
  expect((await deliveryRow(unproven.delivery.id)).error_code).toBe("gmail_digest_rule_changed");
  expect(await item(unproven.mail.id)).toEqual(before);
});

it("a scheduled start ends a delivery without a confirmed launch mode and preserves reviews, facts and audits", async () => {
  const automation = await providerAutomation();
  const { digest, connectionId } = automation;
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const item = (id: string) => mailItem(digest.id, id);
  const earlier = await providerReviewRound(automation, eth, true);
  const runId = earlier.delivery.run_id;
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding - 'conversation_launch' WHERE id=$1`, [digest.id]);
  const facts = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM plugin_phd_application.application_mail_facts WHERE application_id=$1`, [eth])).rows[0].n as number;
  const kept = async () => ({ review: await item(earlier.mail.id), fact: await item(earlier.factMail!.id), facts: await facts(), audits: await auditRows(runId), logs: await readLogs(runId), application: await appRow(eth) });
  const before = await kept();
  // The fact is recorded; its message settles only with the round (it stays as it is, and a later read replays it).
  expect(before.facts).toBe(1);
  expect(before.application).toMatchObject({ status: "interview" });
  await newMail(connectionId, digest.id, 1);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(0);
  const ended = await deliveryRow(earlier.delivery.id);
  expect(ended).toMatchObject({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await db.pool.query(`SELECT status,last_error_code,failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ status: "paused", last_error_code: "gmail_digest_launch_reconfirm_required", failure_count: 0 });
  expect(await kept()).toEqual(before);
  await failAndSettle(runId);
  await withTransaction(db.pool, (tx) => endGmailDigestIn(tx, { spaceId: space, userId: owner }, digest.id));
  expect(await deliveryRow(earlier.delivery.id)).toEqual(ended);
  expect(await kept()).toEqual(before);
});

it("keeps a mail review flag when an accepted new card ends the delivery before settlement", async () => {
  const automation = await providerAutomation();
  const { digest } = automation;
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const item = (id: string) => mailItem(digest.id, id);
  const newCard = async () => {
    const changed = await proposeGmailApplicationUpdates(db.pool, config, automation.run, space, { effects: ["interview"] }, randomUUID());
    const cardId = String(changed.modelResult.proposal_id);
    const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: cardId, agent_id: digest.agent_id,
      runtime_profile_id: digest.runtime_binding.runtime_profile_id, model: "synthetic-provider-a" }));
    const accepted = await accept(cardId, chosen.card_revision);
    expect(accepted.statusCode, accepted.body).toBe(200);
  };
  const current = await providerReviewRound(automation, eth);
  await newCard();
  expect(await deliveryRow(current.delivery.id)).toMatchObject({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect(await item(current.mail.id)).toMatchObject({ status: "review", reason: "unclear_fact", candidate_application_ids: [eth] });
  await failAndSettle(current.delivery.run_id);
  expect(await item(current.mail.id)).toMatchObject({ status: "review" });
});

it("ADR 0037 §7 review: the combined Gmail card never lists an earlier authorization awaiting a new card as already allowed — it drafts the application part again, changing that automation in place", async () => {
  const { run, digest } = await confirmedAutomation(["interview"]);
  expect((await proposeGmailSetup(db.pool, config, run, space, { application_updates: { effects: ["interview"] } }, randomUUID())).modelResult)
    .toMatchObject({ ok: true, already_allowed: ["application_updates"] });
  // As confirmed before cards said it runs as the conversation runs: still active until its next start pauses it.
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding - 'conversation_launch' WHERE id=$1`, [digest.id]);
  const redrafted = await proposeGmailSetup(db.pool, config, run, space, { application_updates: { effects: ["interview"] } }, randomUUID());
  expect(redrafted.modelResult, JSON.stringify(redrafted.modelResult)).toMatchObject({ ok: true, reused: [] });
  expect(redrafted.modelResult).not.toHaveProperty("already_allowed");
  const card = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [redrafted.modelResult.proposal_id])).rows[0].payload_json;
  expect(card.parts).toEqual([expect.objectContaining({ kind: "application", replaces_digest_id: digest.id })]);
});

it("taints a Run that only reads the ledger or the automation's outcomes, and keeps its arguments and results out of event logs", async () => {
  const { PRIVATE_TOOL_CALL_ACTIONS } = await import("../src/modules/runtimeAdapters/privateToolCalls.js");
  expect(PRIVATE_TOOL_CALL_ACTIONS).toEqual(expect.arrayContaining(["plugin.phd_application.mail_fact.list", "source.gmail.application_updates.list"]));
  const { run, session } = await confirmedAutomation(["interview"]);
  const plugins = async (id: string) => ((await loadRunRow(id)).context_taint_json as { plugin_reads?: unknown[] } | null)?.plugin_reads ?? [];
  // A fresh private conversation of the Project that never read Gmail and holds no earlier read.
  const other = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [other, space, owner, project]);
  const ledgerTurn = await ownerTurn(run, other, ["plugin.phd_application.mail_fact.list", "plugin.phd_application.application.create"]);
  expect(await plugins(ledgerTurn)).toEqual([]);
  const read = await toolCall(await loadRunRow(ledgerTurn), "plugin.phd_application.mail_fact.list", { project_id: project });
  expect(read instanceof OperationToolResponse ? read.httpStatus : read, JSON.stringify(read)).toBe(200);
  expect(await plugins(ledgerTurn)).toEqual([{ plugin_id: "core:gmail_digest", data_class: "sensitive", owner_user_id: owner }]);
  // The conversation tool listing per-message outcomes holds the same.
  const listTurn = await ownerTurn(run, other, ["source.gmail.application_updates.list"]);
  expect((await listGmailApplicationUpdates(db.pool, config, listTurn, space)).modelResult).toMatchObject({ ok: true });
  expect(await plugins(listTurn)).toEqual(expect.arrayContaining([{ plugin_id: "core:gmail_digest", data_class: "sensitive", owner_user_id: owner }]));
  // The read is recorded, not a lock: the same Run still makes an ordinary Applications write.
  expect((await toolCall(await loadRunRow(ledgerTurn), "plugin.phd_application.application.create", { project_id: project, institution: "After reading", program: "PhD" }) as OperationToolResponse).httpStatus).toBe(200);
  void session;
});

it("ends a running delivery of another rule version — none recorded before an upgrade — without counting an attempt, and starts the current one", async () => {
  const { connectionId, run, digest, session } = await confirmedAutomation(["interview"]);
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const old = await runningDelivery(digest.id);
  // As a Run started before deliveries carried their rule version: it is not even claimed any more.
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,gmail_digest,rule_version}' WHERE id=$1`, [old.run_id]);
  await db.pool.query(`UPDATE runs target SET runtime_profile_id=source.runtime_profile_id,runtime_key=source.runtime_key,runtime_profile_snapshot_json=source.runtime_profile_snapshot_json
      FROM runs source WHERE target.id=$1 AND source.id=$2`, [old.run_id, run]);
  expect(await new PgRunRepository(db.pool, config).markRunRunning({ run_id: old.run_id, space_id: space, started_at: new Date().toISOString() })).toBeNull();
  const loadRun = () => loadRunRow(old.run_id);
  // Its settlement (here a failed Run) ends the delivery, counting nothing on the mail or the automation.
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [old.run_id]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), null, async () => null)).toBeNull();
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [old.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await items(digest.id))[0]).toMatchObject({ google_message_id: mail!.id, status: "pending", attempts: 0 });
  expect((await db.pool.query(`SELECT failure_count,retry_not_before FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ failure_count: 0, retry_not_before: null });
  // One still running when the scheduler next looks is ended by the start, which then starts this version.
  const ended = await loadRun();
  expect((await recordHostThreadOutcome(config, ended.host_task_thread_id!, ended, false)).claim).toBe("released");
  await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,summary,metadata_json,created_at)
    VALUES ($1,$2,$3,9999,'chat_completed','failed','',$4::jsonb,now())`, [randomUUID(), space, ended.id, "{}"]);
  await db.pool.query(`UPDATE gmail_digest_deliveries SET status='running',error_code=NULL,finished_at=NULL WHERE id=$1`, [old.id]);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [old.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  const current = await runningDelivery(digest.id);
  expect(current.id).not.toBe(old.id);
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
  void session;
});

it("admits concurrent facts of one Run and a disconnect racing them without a deadlock, and refuses facts once the connection is gone", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview", "rejected"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const oxford = await application("University of Oxford", "DPhil in Engineering");
  const [first, second, third] = await newMail(connectionId, digest.id, 3);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (applicationId: string, message: Mail, status: string) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: applicationId,
    expected_revision: (await appRow(applicationId)).revision, source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status } });
  // Two facts of the same Run at once: each holds the Run FOR SHARE and reads its taint without upgrading.
  const [a, b] = await Promise.all([apply(eth, first!, "interview"), apply(oxford, second!, "rejected")]);
  expect([a.httpStatus, b.httpStatus], JSON.stringify([a.body, b.body])).toEqual([200, 200]);
  // A fact racing the owner's disconnect: one commits first; neither deadlocks, and afterwards nothing is recorded.
  const [fact, disconnected] = await Promise.all([
    apply(eth, third!, "rejected"),
    action("source.gmail.connection.disconnect", { connection_id: connectionId }),
  ]);
  expect([200, 404]).toContain(fact.httpStatus);
  expect(disconnected.statusCode, disconnected.body).toBe(200);
  expect((await apply(oxford, third!, "rejected")).httpStatus).toBe(404);
});

/** Holds Gmail's full-message answers until `open()` (the read is then inside its Gmail page, past its proof wait). */
function holdGmailMessages(delayMs?: number) {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  let reached!: () => void;
  const fetching = new Promise<void>((resolve) => { reached = resolve; });
  vi.mocked(globalThis.fetch).mockImplementation(async (url, init) => {
    if (/\/messages\/[0-9a-f]+\?/.test(String(url)) && new URL(String(url)).searchParams.get("format") === "full") {
      reached();
      // A slow answer ends when the request is aborted, as a real fetch does.
      await (delayMs === undefined ? opened : new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(init.signal!.reason); }, { once: true });
      }));
    }
    return stub(String(url), init);
  });
  return { open, fetching };
}
const readLogs = async (runId: string) => (await db.pool.query(`SELECT count(*)::int AS n FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows[0].n as number;
const lockWaiters = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`)).rows[0].n as number;
async function until(condition: () => Promise<boolean>, what: string, ms = 5000) {
  const end = Date.now() + ms;
  while (!await condition()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

it("stores each Run tool token with the launch it is issued for: in a relaunch's window, with real Run token authentication, the new token is its own launch and never the earlier one", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { launchId } = await launch(run, runId, hostId);
  const identities = new PgRunToolIdentityRepository(db.pool);
  const read = (token: string) => callRunTool(config, runId, token, "source.gmail.digest.read", {});
  // The first launch's token, issued with its nonce (bound on the attempt).
  const l1 = launchId();
  const first = await identities.issue({ id: runId, space_id: space }, 60_000, null, l1);
  expect((await identities.resolve(first, runId))?.launch_id).toBe(l1);
  // A relaunch issues its token for its new nonce before binding that nonce on the attempt. In that window the
  // attempt still names the earlier launch, which may read — yet the new token resolves to its
  // own launch only, so its request is not admitted as the earlier launch's; the earlier token stops at once.
  const l2 = randomUUID();
  const second = await identities.issue({ id: runId, space_id: space }, 60_000, null, l2);
  expect(await identities.resolve(first, runId)).toBeNull();
  expect((await identities.resolve(second, runId))?.launch_id).toBe(l2);
  expect((await read(first)).statusCode).toBe(401);
  const early = await read(second);
  expect(early.statusCode, early.body).toBe(409);
  expect(early.body).toContain("gmail_digest_runtime_changed");
  expect(early.body).not.toContain(BODY_MARK);
  expect(await readLogs(runId)).toBe(0);
  // Bound, the same token's launch reads.
  expect(await new PgRunRepository(db.pool, config).bindAttemptLaunch({ space_id: space, run_id: runId, launch_id: l2, expected_launch_id: l1,
    isolation: { host_id: hostId, host_kind: "server", egress_profile: "default", sandbox_mode: "read_write" } as never })).toBe(true);
  const bound = await read(second);
  expect(bound.statusCode, bound.body).toBe(200);
  expect((await db.pool.query(`SELECT launch_id FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows).toEqual([{ launch_id: l2 }]);
  // A token without a launch (a row from before tokens carried one, that the upgrade could not bind) never resolves.
  await db.pool.query(`UPDATE run_tool_identities SET launch_id=NULL WHERE run_id=$1`, [runId]);
  expect(await identities.resolve(second, runId)).toBeNull();
  expect((await read(second)).statusCode).toBe(401);
});

it("binds a mail read, its release, facts and flags to the launch the request came from: a relaunch never admits an earlier launch's request", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, tool, relaunch, launchId } = await launch(run, runId, hostId);
  const first = launchId();
  // In flight: the first launch's read is inside Gmail when the Run is relaunched. The earlier request's release is
  // withheld: no mail, no log.
  const held = holdGmailMessages();
  const inFlight = call("source.gmail.digest.read", {}, first);
  await held.fetching;
  const second = await relaunch();
  held.open();
  const withheld = await inFlight;
  expect(withheld.httpStatus, JSON.stringify(withheld.body)).not.toBe(200);
  expect(JSON.stringify(withheld.body)).not.toContain(BODY_MARK);
  expect(await readLogs(runId)).toBe(0);
  expect((await db.pool.query(`SELECT message_count FROM gmail_digest_deliveries WHERE run_id=$1`, [runId])).rows[0].message_count).toBe(0);
  // Nor does a new request of the earlier launch read, record or flag anything; the current launch does.
  expect((await call("source.gmail.digest.read", {}, first)).httpStatus).toBe(409);
  const current = await call("source.gmail.digest.read", {}, second);
  expect(current.httpStatus, JSON.stringify(current.body)).toBe(200);
  const fact = (from: string) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: 1,
    source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect: { kind: "status", status: "interview" } }, from);
  expect((await fact(first)).httpStatus).toBe(404);
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "unclear_fact" }, first))).toContain("gmail_digest_unavailable");
  expect((await fact(second)).httpStatus).toBe(200);
  expect(await appRow(eth)).toMatchObject({ status: "interview" });
});

it("holds the Gmail page to the read's one end-to-end budget, inside the caller's 65-second timeout", async () => {
  // `toolRequestTimeoutMs` (packages/agent-cli/src/toolRequest.ts) gives this tool 65 s; 10 s stay for the release and response.
  expect(GMAIL_DIGEST_READ_BUDGET_MS).toBeLessThanOrEqual(65_000 - 10_000);
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  __setGmailDigestReadBudgetForTests(1_500);
  const { call } = await launch(run, runId, hostId);
  // Gmail answers slowly: the read ends within its one budget (a timeout, no mail).
  holdGmailMessages(4_000);
  const started = Date.now();
  const slow = await call("source.gmail.digest.read", {});
  // The page the budget ended is the 504 timeout with its own code and guidance, not a generic 503.
  expect(slow.httpStatus, JSON.stringify(slow.body)).toBe(504);
  expect(slow.body).toMatchObject({ error: { metadata: { code: "gmail_upstream_timeout" } } });
  expect(JSON.stringify(slow.body)).toContain("Gmail did not answer within this read's time limit");
  expect(Date.now() - started).toBeLessThan(3_000);
  expect(await readLogs(runId)).toBe(0);
});

it("takes the Project before the Run for a fact as the next page's release does: concurrent across pages, no deadlock", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const mails = await newMail(connectionId, digest.id, 11);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { id: deliveryId, run_id: runId } = await runningDelivery(digest.id);
  // A durable delivery that was created before the scheduler bounded each batch to one page.
  await db.pool.query(`UPDATE gmail_digest_deliveries SET message_ids=$2::jsonb WHERE id=$1`, [deliveryId, JSON.stringify(mails.map(mail => mail.id))]);
  const { call } = await launch(run, runId, hostId);
  const page1 = await call("source.gmail.digest.read", {});
  expect(page1.httpStatus, JSON.stringify(page1.body)).toBe(200);
  const token = (page1.body as { data: { next_page_token: string | null } }).data.next_page_token;
  expect(token).toBeTruthy();
  // Interleave deterministically: a reader holds the Run FOR SHARE, so page 2's release waits for the Run
  // FOR UPDATE while holding the Project FOR SHARE; then page 1's fact starts. Locking the Run before the
  // Project, the fact would hold the Run FOR SHARE and wait for that Project: a deadlock once the reader ends.
  const blocker = await db.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [runId]);
    const page2 = call("source.gmail.digest.read", { page_token: token });
    await until(async () => await lockWaiters() >= 1, "page 2's release to wait for the Run");
    const fact = call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: 1,
      source: { kind: "gmail", message_id: mails[0]!.id, received_at: iso(mails[0]!.at) }, effect: { kind: "status", status: "interview" } });
    await until(async () => await lockWaiters() >= 2, "the fact to wait");
    await blocker.query("COMMIT");
    const [second, recorded] = await Promise.all([page2, fact]);
    expect([second.httpStatus, recorded.httpStatus], JSON.stringify([second.body, recorded.body])).toEqual([200, 200]);
    expect((second.body as { data: { items: unknown[] } }).data.items).toHaveLength(1);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
  }
  expect(await appRow(eth)).toMatchObject({ status: "interview" });
});

it("drains accumulated mail in single-read batches using the original Project authorization", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const pageSize = GMAIL_DIGEST_LIMITS.messagesPerCall;
  const mails = await newMail(connectionId, digest.id, 2 * pageSize + 1);
  const served: string[] = [];

  for (const count of [pageSize, pageSize, 1]) {
    expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(1);
    const { run_id: runId } = await runningDelivery(digest.id);
    const { call, tool } = await launch(run, runId, hostId);
    const result = await call("source.gmail.digest.read", {});
    expect(result.httpStatus, JSON.stringify(result.body)).toBe(200);
    const read = result.body.data as { items: { id: string }[]; more_in_window: boolean; next_page_token: string | null };
    expect(read).toMatchObject({ more_in_window: false, next_page_token: null });
    expect(read.items).toHaveLength(count);
    served.push(...read.items.map(item => item.id));
    for (const item of read.items) await tool("source.gmail.application_updates.flag", { message_id: item.id, reason: "no_update" });
    expect(await settleAs(runId, digest.session_id, "succeeded", "No updates needed.")).not.toBeNull();
    await releaseThread(runId);
  }

  expect(served).toEqual(mails.map(mail => mail.id));
  expect(await items(digest.id)).toEqual(mails.map(mail => expect.objectContaining({ google_message_id: mail.id, status: "done", attempts: 0 })));
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(0);
  expect((await db.pool.query(`SELECT grant_id,status,failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ grant_id: digest.grant_id, status: "active", failure_count: 0 });
});

it("reports Google OAuth expiry consistently and settles the stopped batch without charging the mail", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { id: deliveryId, run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  __setGmailRefreshClockForTests(() => Date.now() + 4_000_000);
  google.refreshError = "invalid_grant";

  const read = await call("source.gmail.digest.read", {});
  expect(read).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "gmail_reauth_required" } } } });
  expect(await settleAs(runId, digest.session_id, "failed", null)).toBeNull();
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [deliveryId])).rows[0])
    .toEqual({ status: "failed", error_code: "gmail_reauth_required" });
  expect(await items(digest.id)).toMatchObject([{ status: "pending", attempts: 0 }]);
  const stopped = { status: "ended", last_error_code: "gmail_reauth_required", retry_at: null, failure_count: 0 };
  const digests = await app.inject({ method: "GET", url: "/api/v1/sources/gmail/digests" });
  expect(GmailDigestListSchema.parse(digests.json()).digests).toMatchObject([stopped]);
  expect((await listGmailApplicationUpdates(db.pool, config, run, space)).modelResult.automations).toMatchObject([stopped]);
  expect((await proposeGmailApplicationUpdates(db.pool, config, run, space, {}, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_reauth_required" });
  expect((await db.pool.query(`SELECT status FROM plugin_data_grants WHERE id=$1`, [digest.grant_id])).rows[0]).toEqual({ status: "revoked" });
});

it("ends an earlier rule version's delivery after a disconnect, and one frozen before its model was pinned, without counting an attempt", async () => {
  // Disconnected while an earlier version's Run is still running: the rule ended it, not its mail.
  const first = await confirmedAutomation(["interview"]);
  await newMail(first.connectionId, first.digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, first.digest.id)).toBe("started");
  const old = await runningDelivery(first.digest.id);
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=jsonb_set(contract_snapshot_json,'{workflow_input_json,gmail_digest,rule_version}','"an-earlier-card"') WHERE id=$1`, [old.run_id]);
  await ok(action("source.gmail.connection.disconnect", { connection_id: first.connectionId }));
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [old.run_id]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRunRow(old.run_id), null, async () => null)).toBeNull();
  expect((await db.pool.query(`SELECT error_code FROM gmail_digest_deliveries WHERE id=$1`, [old.id])).rows[0].error_code).toBe("gmail_digest_rule_changed");
  expect((await items(first.digest.id))[0]).toMatchObject({ attempts: 0 });
  expect((await db.pool.query(`SELECT failure_count FROM gmail_digests WHERE id=$1`, [first.digest.id])).rows[0].failure_count).toBe(0);
});

it("never claims a Run whose contract lacks the confirmed model, ends it at the next start, and counts no attempt", async () => {
  const { connectionId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const old = await runningDelivery(digest.id);
  // As a Run started before Runs carried their confirmed model (the merged baseline): current rule version, no model.
  await db.pool.query(`UPDATE runs SET contract_snapshot_json=contract_snapshot_json #- '{workflow_input_json,gmail_digest,pinned_model}' WHERE id=$1`, [old.run_id]);
  const authorization = await new PgRunRepository(db.pool, config).checkRunExecutionAuthorization(await loadRunRow(old.run_id));
  expect(authorization).toMatchObject({ allowed: false, error_code: "gmail_digest_rule_changed" });
  // The scheduler is not held by it; the start ends it without an attempt and starts the current one.
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [old.run_id]);
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBeGreaterThanOrEqual(0);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [old.id])).rows[0]).toEqual({ status: "failed", error_code: "gmail_digest_rule_changed" });
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
});

it("counts a failed delivery against its mail only when a launch of its Run actually had it", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const unproven = await runningDelivery(digest.id);
  // The launch failed before it read anything: the runtime failed, not the mail.
  await launch(run, unproven.run_id, hostId);
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [unproven.run_id]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRunRow(unproven.run_id), null, async () => null)).toBeNull();
  expect((await db.pool.query(`SELECT error_code FROM gmail_digest_deliveries WHERE id=$1`, [unproven.id])).rows[0].error_code).toBe("gmail_digest_run_failed");
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
  expect((await db.pool.query(`SELECT failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].failure_count).toBe(1);
});

it("ADR 0036: opens the card although the conversation's own binding cannot run it, names each candidate's reason, and lets only the owner choose another Agent and model, frozen in their private execution conversation", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  // This conversation's Agent runs on a runtime its Host has no installation of: its private conversation cannot run it now.
  await useRuntime(conversation.agent, conversation.run, "codex_cli");
  await db.pool.query(`UPDATE session_conversation_backends SET runtime_key_snapshot='codex_cli',session_config_json='[]'::jsonb WHERE session_id=$1`, [conversation.session]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  expect(drafted.modelResult).toMatchObject({ ok: true, execution: { preselected: null, available_choices: 0, unavailable_choices: 1 } });
  expect(String(drafted.modelResult.next_step)).toContain("lists each configuration with the reason");
  const proposalId = String(drafted.modelResult.proposal_id);
  const card = (await db.pool.query(`SELECT summary,payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0];
  expect(card.payload_json.runtime_binding).toBeNull();
  expect(card.summary).toContain("No Agent and model is chosen yet");
  expect((await accept(proposalId)).json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unselected" } });

  // Another Agent of the Project that its owner's conversation can run, with two models in its picker.
  const other = await ownerConversation(conversation.hostId);
  const options = (id = proposalId) => app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({ proposal_id: id }))}` });
  const listed = await options();
  expect(listed.statusCode, listed.body).toBe(200);
  expect(listed.json().data).toMatchObject({ applies: true, selected: null, scope: { mailbox_email: expect.any(String), effects: ["interview"], results_to: "private", reader_count: 0 } });
  expect(modelRows(listed.json().data).map((row) => [row.agent_id, row.model, row.available, row.reason])).toEqual([
    [conversation.agent, null, false, "runtime_unavailable"],
    [other.agent, "default", true, null],
    [other.agent, "synthetic-model-a", true, null],
    [other.agent, "synthetic-model-b", true, null],
  ]);
  const profile = listed.json().data.configurations[1].runtime_profile_id;
  // Only the owner sees and changes their card; an unavailable candidate is never chosen.
  as(admin);
  expect((await options()).statusCode).toBe(404);
  expect((await action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: other.agent, runtime_profile_id: profile, model: "synthetic-model-b" })).statusCode).toBe(404);
  as(owner);
  const refused = await action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: conversation.agent,
    runtime_profile_id: listed.json().data.configurations[0].runtime_profile_id, model: "synthetic-model-a" });
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable", reason: "runtime_unavailable" } });
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: other.agent, runtime_profile_id: profile, model: "synthetic-model-b" }));
  expect(chosen).toMatchObject({ selected: { agent_id: other.agent, model: "synthetic-model-b" }, summary: expect.stringContaining("synthetic-model-b") });
  const revised = (await db.pool.query(`SELECT id,status,summary,payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0];
  expect(revised).toMatchObject({ status: "pending", payload_json: { agent_id: other.agent, session_id: conversation.session, runtime_binding: { pinned_model: "synthetic-model-b", runtime_key: "claude_code" } } });
  expect(revised.summary).toContain("synthetic-model-b");

  // Acceptance rechecks the choice: once its Host went offline it is refused with why; back online it is frozen.
  await db.pool.query(`UPDATE hosts SET status='offline' WHERE id=$1`, [other.hostId]);
  const offline = await accept(proposalId);
  expect(offline.statusCode).toBe(409);
  expect(offline.json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable" } });
  expect(offline.json().error.message).toContain("offline");
  await db.pool.query(`UPDATE hosts SET status='online',last_heartbeat_at=now() WHERE id=$1`, [other.hostId]);
  const accepted = await accept(proposalId);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  expect(digest).toMatchObject({ agent_id: other.agent, runtime_binding: { pinned_model: "synthetic-model-b" } });
  expect(digest.session_id).not.toBe(conversation.session);
  expect((await db.pool.query(`SELECT agent_id,session_config_json FROM session_conversation_backends WHERE session_id=$1`, [digest.session_id])).rows)
    .toEqual([{ agent_id: other.agent, session_config_json: [{ id: "model", type: "select", value: "synthetic-model-b", category: "model" }] }]);
  // The conversation it was asked in is untouched, and a decided card is no longer changed.
  expect((await db.pool.query(`SELECT runtime_key_snapshot FROM session_conversation_backends WHERE session_id=$1`, [conversation.session])).rows[0].runtime_key_snapshot).toBe("codex_cli");
  expect((await action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: other.agent, runtime_profile_id: profile, model: "synthetic-model-a" })).statusCode).toBe(409);

  // With no Agent of its own on the Project's list, the Project's Assistant is the default.
  await db.pool.query(`UPDATE project_agent_links SET status='removed',removed_at=now() WHERE project_id=$1`, [project]);
  await db.pool.query(`UPDATE agents SET agent_kind='system_assistant',project_id=$2 WHERE id=$1`, [other.agent, project]);
  const assistantCard = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  expect(assistantCard.modelResult).toMatchObject({ ok: true, execution: { preselected: { model: "synthetic-model-b" } } });
  const assistantOptions = (await options(String(assistantCard.modelResult.proposal_id))).json().data;
  expect(assistantOptions.selected).toMatchObject({ agent_id: other.agent });
  expect(new Set(assistantOptions.configurations.map((row: { agent_kind: string }) => row.agent_kind))).toEqual(new Set(["system_assistant"]));
});

it("ADR 0036: the combined card's application part is chosen the same way, its line redrawn in the one card, and accepted on the choice", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const drafted = await proposeGmailSetup(db.pool, config, conversation.run, space, { read: true, application_updates: { effects: ["offer"] } }, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
  const proposalId = String(drafted.modelResult.proposal_id);
  const before = (await db.pool.query(`SELECT summary,payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0];
  expect(before.summary).toContain("synthetic-model-a");
  expect(before.payload_json.parts[0].card_summary).toContain("synthetic-model-a");
  const listed = await app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({ proposal_id: proposalId }))}` });
  expect(listed.json().data).toMatchObject({ applies: true, selected: { model: "synthetic-model-a" }, scope: { effects: ["offer"], results_to: "private" } });
  const profile = listed.json().data.configurations[0].runtime_profile_id;
  await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: conversation.agent, runtime_profile_id: profile, model: "synthetic-model-b" }));
  const after = (await db.pool.query(`SELECT summary,payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0];
  expect(after.summary).toContain("synthetic-model-b");
  expect(after.summary).toContain("On request: Agents may read and search");
  expect(after.payload_json.parts[0]).toMatchObject({ runtime_binding: { pinned_model: "synthetic-model-b" }, card_summary: expect.stringContaining("synthetic-model-b") });
  const accepted = await accept(proposalId);
  expect(accepted.statusCode, accepted.body).toBe(200);
  expect((await db.pool.query(`SELECT runtime_binding FROM gmail_digests WHERE proposal_id=$1 AND kind='application'`, [proposalId])).rows[0].runtime_binding).toMatchObject({ pinned_model: "synthetic-model-b" });
});

// ---------------------------------------------------------------------------
// Regressions of the first review of ADR 0036 (one or more per finding)
// ---------------------------------------------------------------------------

const executionOptions = (proposalId: string) =>
  app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({ proposal_id: proposalId }))}` });
/** The page of the card's candidates that `cursor` (a page's `next_cursor`) starts. */
const executionOptionsAt = (proposalId: string, cursor: string) =>
  app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({ proposal_id: proposalId, cursor }))}` });
/** Makes the conversation's Agent the Project's own Assistant (off the Project's list, as an Assistant is). */
async function makeProjectAssistant(agent: string) {
  await db.pool.query(`UPDATE project_agent_links SET status='removed',removed_at=now() WHERE project_id=$1 AND agent_id=$2`, [project, agent]);
  await db.pool.query(`UPDATE agents SET agent_kind='system_assistant',project_id=$2 WHERE id=$1`, [agent, project]);
}
const removeFromProject = (agent: string) =>
  db.pool.query(`UPDATE project_agent_links SET status='removed',removed_at=now() WHERE project_id=$1 AND agent_id=$2`, [project, agent]);

it("ADR 0036 review: the Project's Assistant chosen on the card is confirmed, scheduled and read for end to end in the owner's private execution conversation", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  await makeProjectAssistant(conversation.agent);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  expect(drafted.modelResult).toMatchObject({ ok: true, execution: { preselected: { model: "synthetic-model-a" } } });
  const proposalId = String(drafted.modelResult.proposal_id);
  expect((await accept(proposalId)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  expect(digest).toMatchObject({ agent_id: conversation.agent, status: "active" });
  // The scheduler starts its turn on the Assistant (the person's own chat stays closed to it), owner-only.
  const mail = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  expect((await db.pool.query(`SELECT agent_id,session_id,trigger_origin,visibility,owner_user_id FROM runs WHERE id=$1`, [delivery.run_id])).rows[0])
    .toEqual({ agent_id: conversation.agent, session_id: digest.session_id, trigger_origin: "automation", visibility: "private", owner_user_id: owner });
  // The Run exactly as the scheduler queued it: it requests the execution conversation's profile the card froze and
  // pins its model; the dispatcher's own routing (`routeRun`, as the orchestrator runs it) then resolves its runtime
  // and snapshot from that request — never copied from the drafting Run here.
  const profile = (await db.pool.query(`SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default`, [conversation.agent])).rows[0].id;
  expect(digest.runtime_binding).toMatchObject({ runtime_profile_id: profile, runtime_key: "claude_code", pinned_model: "synthetic-model-a" });
  const queued = await loadRunRow(delivery.run_id);
  expect(queued).toMatchObject({ requested_runtime_profile_id: profile, runtime_profile_id: null, runtime_profile_snapshot_json: null });
  expect((queued.model_override_json as { acp_session_config?: unknown }).acp_session_config).toMatchObject([{ id: "model", value: "synthetic-model-a" }]);
  const routed = await new PgRouteDecisionRepository(db.pool).routeRun(queued);
  expect(routed).toMatchObject({ runtime_profile_id: profile, runtime_key: "claude_code" });
  expect(routed.runtime_profile_snapshot_json).toMatchObject({ runtime_key: "claude_code", execution_host_id: conversation.hostId });
  // Its mail is released to that Run only after its launch proved the confirmed model. Synthetic Host: the echoed
  // option, the launch binding and the model proof are recorded here as the ACP controller would; no runtime runs.
  const { call } = await launch(null, delivery.run_id, conversation.hostId);
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect((read.body as { data: { items: { id: string }[] } }).data.items.map((item) => item.id)).toEqual(mail.map((m) => m.id));
  expect(await readLogs(delivery.run_id)).toBe(1);
});

it("ADR 0036 review: another Project's Assistant is never admitted to the owner's automation turn", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  await makeProjectAssistant(conversation.agent);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  expect((await accept(proposalId)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  const otherProject = randomUUID();
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())`, [otherProject, space, owner]);
  await db.pool.query(`UPDATE agents SET project_id=$2 WHERE id=$1`, [conversation.agent, otherProject]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].last_error_code).toBe("gmail_digest_agent_not_in_project");
  expect(await runningDelivery(digest.id)).toBeUndefined();
});

it("ADR 0036 review: an Agent removed from the Project starts nothing and has no mail released, whatever its earlier turns", async () => {
  const { connectionId, agent, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  // Removed before the start: the execution conversation's earlier turns keep nothing running.
  await removeFromProject(agent);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].last_error_code).toBe("gmail_digest_agent_not_in_project");
  expect(await runningDelivery(digest.id)).toBeUndefined();
  // Added again, it starts; removed while its Run is running, its mail is not released.
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: owner });
  await db.pool.query(`UPDATE gmail_digests SET retry_not_before=NULL WHERE id=$1`, [digest.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  const { call } = await launch(run, delivery.run_id, hostId);
  await removeFromProject(agent);
  const refused = await call("source.gmail.digest.read", {});
  expect(refused.httpStatus).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("gmail_digest_agent_not_in_project");
  expect(await readLogs(delivery.run_id)).toBe(0);
});

it("ADR 0036 review: acceptance is bound to the card revision the owner saw — never one changed in another tab, nor one without a revision", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const shown = (await executionOptions(proposalId)).json().data;
  expect(shown).toMatchObject({ selected: { model: "synthetic-model-a" }, next_cursor: null, card_revision: await cardRevision(proposalId) });
  // Another tab chooses another model: the first tab's revision no longer applies.
  const key = randomUUID();
  const select = () => app.inject({ method: "POST", url: "/api/v1/actions/source.gmail.application_updates.select_execution", headers: { "idempotency-key": key },
    payload: { proposal_id: proposalId, agent_id: conversation.agent, runtime_profile_id: shown.configurations[0].runtime_profile_id, model: "synthetic-model-b" } });
  const other = await ok(select());
  expect(other.card_revision).not.toBe(shown.card_revision);
  const stale = await accept(proposalId, shown.card_revision);
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error).toMatchObject({ metadata: { code: "proposal_revision_changed" } });
  const unbound = await accept(proposalId, null);
  expect(unbound.statusCode).toBe(409);
  expect(unbound.json().error).toMatchObject({ metadata: { code: "gmail_card_revision_required" } });
  expect((await db.pool.query(`SELECT status FROM proposals WHERE id=$1`, [proposalId])).rows[0].status).toBe("pending");
  expect((await accept(proposalId, other.card_revision)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT runtime_binding FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0].runtime_binding).toMatchObject({ pinned_model: "synthetic-model-b" });
  // A decided card shows no choices any more; a replayed choice is shown again, but only while the owner reads the Project.
  expect((await executionOptions(proposalId)).json().error).toMatchObject({ metadata: { code: "gmail_card_not_pending" } });
  expect((await select()).statusCode).toBe(200);
  await db.pool.query(`UPDATE projects SET owner_user_id=$2 WHERE id=$1`, [project, peer]);
  await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [project, owner]);
  expect((await select()).statusCode).toBe(404);
  expect((await executionOptions(proposalId)).statusCode).toBe(404);
});

it("ADR 0036 / 0039 §3: a card freezes the one rule it names — an older card never overwrites a newer version of it or revives it once ended, and no card touches another automation", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const draft = async (input: Record<string, unknown>) => {
    const drafted = await rawProposeApplicationCard(db.pool, config, conversation.run, space, { effects: ["interview"], ...input } as never, randomUUID());
    expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
    return String(drafted.modelResult.proposal_id);
  };
  const first = await draft({});
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [first])).rows[0].payload_json).toMatchObject({ replaces_digest_id: null, replaces_proposal_id: null });
  expect((await accept(first)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [first])).rows[0];
  const other = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [await (async () => { const id = await draft({ create_new: true }); expect((await accept(id)).statusCode).toBe(200); return id; })()])).rows[0];
  // Two change cards for the first rule, drafted against the same version: the newer is accepted first, the older then refused.
  const older = await draft({ digest_id: digest.id, effects: ["offer"] }), newer = await draft({ digest_id: digest.id, effects: ["rejected"] });
  for (const card of [older, newer]) expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [card])).rows[0].payload_json).toMatchObject({ replaces_digest_id: digest.id, replaces_proposal_id: first });
  expect((await accept(newer)).statusCode).toBe(200);
  const overwrite = await accept(older);
  expect(overwrite.statusCode).toBe(409);
  expect(overwrite.json().error).toMatchObject({ metadata: { code: "gmail_digest_changed" } });
  expect((await db.pool.query(`SELECT effects,proposal_id FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ effects: ["rejected"], proposal_id: newer });
  // A change card drafted against it revives nothing once the owner ended it.
  const change = await draft({ digest_id: digest.id });
  await withTransaction(db.pool, (tx) => endGmailDigestIn(tx, { spaceId: space, userId: owner }, digest.id));
  const revived = await accept(change);
  expect(revived.statusCode).toBe(409);
  expect(revived.json().error).toMatchObject({ metadata: { code: "gmail_digest_changed" } });
  // The other automation was never touched: its card, effects and own consent stay.
  expect((await db.pool.query(`SELECT status,proposal_id,effects,grant_id FROM gmail_digests WHERE id=$1`, [other.id])).rows[0])
    .toEqual({ status: "active", proposal_id: other.proposal_id, effects: ["interview"], grant_id: other.grant_id });
  expect((await db.pool.query(`SELECT status,subject_id FROM plugin_data_grants WHERE id=$1`, [other.grant_id])).rows[0]).toEqual({ status: "active", subject_id: other.id });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE gmail_connection_id=$1 AND status<>'ended'`, [connectionId])).rows[0].n).toBe(1);
});

it("ADR 0039 §3: two first cards are two independent automations, also identical ones; each holds its own consent, and ending one ends only its own", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const draft = async () => String((await rawProposeApplicationCard(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID())).modelResult.proposal_id);
  const a = await draft(), b = await draft();
  for (const card of [a, b]) expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [card])).rows[0].payload_json).toMatchObject({ replaces_digest_id: null, replaces_proposal_id: null });
  expect((await accept(a)).statusCode).toBe(200);
  // Both accepted, in any order: the second is a second automation, never a change of the first.
  expect((await accept(b)).statusCode).toBe(200);
  const rows = (await db.pool.query(`SELECT d.id,d.proposal_id,d.session_id,d.grant_id,g.subject_id,g.status AS grant_status FROM gmail_digests d JOIN plugin_data_grants g ON g.id=d.grant_id
      WHERE d.gmail_connection_id=$1 ORDER BY d.created_at`, [connectionId])).rows;
  expect(rows.map((row) => row.proposal_id)).toEqual([a, b]);
  expect(new Set(rows.map((row) => row.id)).size).toBe(2);
  expect(rows.every((row) => row.subject_id === row.id && row.grant_status === "active")).toBe(true);
  // Each has its own private execution conversation, so its rounds never wait on the other's.
  expect(rows[0].session_id).not.toBe(rows[1].session_id);
  // Accepting the same card again (a retried decision) neither adds nor changes anything: it is no longer pending.
  expect((await accept(a)).statusCode).toBe(404);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE gmail_connection_id=$1`, [connectionId])).rows[0].n).toBe(2);
  // A third request naming neither is answered with both, never applied to the first.
  const asked = await rawProposeApplicationCard(db.pool, config, conversation.run, space, { effects: ["offer"] }, randomUUID());
  expect(asked.modelResult).toMatchObject({ ok: false, error: "gmail_digest_target_ambiguous" });
  expect((asked.modelResult as { candidates: { digest_id: string }[] }).candidates.map((c) => c.digest_id)).toEqual(rows.map((row) => row.id));
  await withTransaction(db.pool, (tx) => endGmailDigestIn(tx, { spaceId: space, userId: owner }, rows[0].id));
  expect((await db.pool.query(`SELECT status FROM plugin_data_grants WHERE id=$1`, [rows[0].grant_id])).rows[0].status).toBe("revoked");
  expect((await db.pool.query(`SELECT d.status,g.status AS grant_status FROM gmail_digests d JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [rows[1].id])).rows[0])
    .toEqual({ status: "active", grant_status: "active" });
});

it("ADR 0036 review: a card whose choice is made on it says so on every Proposal entry; an ordinary summary card does not", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const card = String((await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID())).modelResult.proposal_id);
  const combined = await proposeGmailSetup(db.pool, config, conversation.run, space, { read: true, application_updates: { effects: ["offer"] } }, randomUUID());
  const setupCard = String((combined.modelResult as { proposal_id?: string }).proposal_id ?? "");
  const summary = await proposeGmailDigest(db.pool, conversation.run, space, { kind: "daily", local_time: "08:00", time_zone: "Europe/London" }, randomUUID());
  const summaryCard = String((summary.modelResult as { proposal_id?: string }).proposal_id ?? "");
  const detail = async (id: string) => (await app.inject({ method: "GET", url: `/api/v1/proposals/${id}` })).json();
  expect((await detail(card)).chosen_on_card).toBe(true);
  expect((await detail(setupCard)).chosen_on_card).toBe(true);
  expect((await detail(summaryCard)).chosen_on_card).toBeUndefined();
  // The detail page offers the choice only to the card's owner: the DTO names the canonical owner of the row, although a
  // strict Gmail payload (standalone or combined) carries no owner field of its own.
  for (const id of [card, setupCard, summaryCard]) {
    expect(Object.keys((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [id])).rows[0].payload_json)).not.toContain("owner_user_id");
    const shown = ProposalOutSchema.parse(await detail(id));
    expect(shown).toMatchObject({ visibility: "private", owner_user_id: owner });
  }
  const listed = (await app.inject({ method: "GET", url: `/api/v1/proposals?status=pending&limit=50` })).json().items as { id: string; chosen_on_card?: boolean; owner_user_id: string | null }[];
  expect(listed.find((row) => row.id === card)).toMatchObject({ chosen_on_card: true, owner_user_id: owner });
  expect(listed.find((row) => row.id === setupCard)).toMatchObject({ chosen_on_card: true, owner_user_id: owner });
  // Naming the owner opens nothing to anyone else: another member reads neither the card nor its choices.
  as(peer);
  for (const id of [card, setupCard]) {
    expect((await app.inject({ method: "GET", url: `/api/v1/proposals/${id}` })).statusCode).toBe(404);
    expect((await executionOptions(id)).statusCode).toBe(404);
  }
  as(owner);
  const home = await new PgFrontendSupportService(db.pool).homeSummary({ spaceId: space, userId: owner }, { pending_preview_limit: "50" } as never);
  const homeRows = home.pending_proposals.items as { id: string; chosen_on_card: boolean }[];
  expect(homeRows.find((row) => row.id === card)?.chosen_on_card).toBe(true);
  expect(homeRows.find((row) => row.id === summaryCard)?.chosen_on_card).toBe(false);
});

it("ADR 0036 review: past 200 available candidates the Project's Assistant is still on the first page and chosen there, and a candidate on a later page is reached by its cursor, chosen and accepted", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  // Every model below is available: 9 Agents × 25 models = 225 rows of ordinary Agents (226 with the model saved in the
  // drafting conversation, offered for its Agent too) before the Assistant would come.
  const models = Array.from({ length: 25 }, (_, index) => `synthetic-model-${String(index).padStart(2, "0")}`);
  await advertiseModels(conversation.hostId, models);
  const agents: string[] = [];
  for (let index = 0; index < 8; index += 1) {
    const extra = await ownerConversation(conversation.hostId);
    agents.push(extra.agent);
  }
  const assistant = await ownerConversation(conversation.hostId);
  await makeProjectAssistant(assistant.agent);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  // The drafting conversation's own Agent and saved model stay the default (the Assistant only when no Agent of the Project's can).
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0].payload_json).toMatchObject({ agent_id: conversation.agent });
  const first = (await executionOptions(proposalId)).json().data;
  // A page is at most 200 rows — a configuration and each of its models one each — and never splits a configuration.
  expect(first.configurations.reduce((n: number, c: { models: unknown[] }) => n + 1 + c.models.length, 0)).toBeLessThanOrEqual(200);
  expect(first.next_cursor).toMatch(/^[01]\.\d{20}\.[A-Za-z0-9_-]+\.\d+$/);
  const assistantRows = modelRows(first).filter((row) => row.agent_kind === "system_assistant" && row.available);
  expect(assistantRows).toHaveLength(26);
  expect(modelRows(first).every((row) => row.available)).toBe(true);
  // The Assistant is chosen on the first page.
  await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: assistant.agent, runtime_profile_id: assistantRows[3]!.runtime_profile_id, model: assistantRows[3]!.model }));
  // Every page continues the one before; together they list every candidate once, the last Agent's last model included —
  // also when an Agent shown on an earlier page leaves the Project between pages (the cursor is keyed, not an offset:
  // the page continuing mid-Agent still continues that Agent at its next candidate).
  expect(modelRows(first).filter((row) => row.agent_id === agents[0])).toHaveLength(26);
  await removeFromProject(agents[0]!);
  const seen = new Set<string>(modelRows(first).map((row) => `${row.agent_id}|${row.model}`));
  let cursor: string | null = first.next_cursor;
  let pages = 1;
  const later: ExecutionModelRow[] = [];
  while (cursor) {
    const page = (await executionOptionsAt(proposalId, cursor)).json().data;
    for (const row of modelRows(page)) { seen.add(`${row.agent_id}|${row.model}`); later.push(row); }
    cursor = page.next_cursor;
    pages += 1;
    expect(pages).toBeLessThan(10);
  }
  expect(seen.size).toBe(10 * 26 + 1);
  const last = later.find((row) => row.agent_id === agents[agents.length - 1] && row.model === models[models.length - 1]);
  expect(last).toBeDefined();
  // A candidate found only on a later page is chosen, shown first on the card's first page, and accepted.
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: last!.agent_id, runtime_profile_id: last!.runtime_profile_id, model: last!.model }));
  // Its whole configuration is shown first, and the saved choice is echoed on both levels.
  expect(chosen.configurations[0]).toMatchObject({ agent_id: last!.agent_id, runtime_profile_id: last!.runtime_profile_id });
  expect(chosen.configurations[0].models.map((m: { model: string }) => m.model)).toContain(last!.model);
  expect(chosen.selected).toEqual({ agent_id: last!.agent_id, runtime_profile_id: last!.runtime_profile_id, model: last!.model });
  expect((await accept(proposalId, chosen.card_revision)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT agent_id,runtime_binding FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0])
    .toMatchObject({ agent_id: last!.agent_id, runtime_binding: { pinned_model: last!.model } });
});
it("ADR 0036 review: a long Agent list never displaces the Project's Assistant or hides a configuration silently, and a choice is checked by itself", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  // Fifty Agents on the Project's list first, none of which can run it; then one that can, past what the card lists.
  for (let index = 0; index < 50; index += 1) {
    const filler = randomUUID();
    await seedAgentWithVersion(db.pool, { agent: filler, version: randomUUID(), space, owner, name: `Filler ${index}`, seedDefaultRuntimeProfile: false });
    await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: filler, userId: owner });
  }
  await removeFromProject(conversation.agent);
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: conversation.agent, userId: owner });
  const assistant = await ownerConversation(conversation.hostId);
  await makeProjectAssistant(assistant.agent);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const listed = (await executionOptions(proposalId)).json().data;
  // The drafting conversation's own Agent is preselected, checked by itself although the first page stops before it
  // (the Assistant and 49 Agents): it is shown first, and the rest of the list continues on the next page.
  expect(listed.selected).toMatchObject({ agent_id: conversation.agent, model: "synthetic-model-a" });
  expect(modelRows(listed)[0]).toMatchObject({ agent_id: conversation.agent, model: "default" });
  expect(listed.next_cursor).toMatch(/^1\./);
  // Agents shown on the first page leave the Project before the next page is read: nothing after them is skipped.
  const firstPageFillers = [...new Set(modelRows(listed).filter((row) => row.agent_kind === "standard" && row.agent_id !== conversation.agent)
    .map((row) => row.agent_id))] as string[];
  expect(firstPageFillers).toHaveLength(49);
  for (const agent of firstPageFillers.slice(0, 3)) await removeFromProject(agent);
  const next = (await executionOptionsAt(proposalId, listed.next_cursor)).json().data;
  expect(modelRows(next).map((row) => [row.agent_id === conversation.agent ? "drafting" : "filler", row.model]))
    .toEqual([["filler", null], ["drafting", "default"], ["drafting", "synthetic-model-a"], ["drafting", "synthetic-model-b"]]);
  expect(next.next_cursor).toBeNull();
  // The Agent the cursor names leaves too: the same cursor continues at the next Agent, from its first candidate.
  await removeFromProject(next.configurations[0].agent_id);
  const again = (await executionOptionsAt(proposalId, listed.next_cursor)).json().data;
  expect(modelRows(again).map((row) => [row.agent_id === conversation.agent ? "drafting" : "filler", row.model]))
    .toEqual([["drafting", "default"], ["drafting", "synthetic-model-a"], ["drafting", "synthetic-model-b"]]);
  const assistantRows = modelRows(listed).filter((row) => row.agent_kind === "system_assistant");
  expect(assistantRows.map((row) => [row.model, row.available])).toEqual([["default", true], ["synthetic-model-a", true], ["synthetic-model-b", true]]);
  // Choosing the Assistant, and then the unlisted Agent's other model, works and is accepted.
  await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: assistant.agent, runtime_profile_id: assistantRows[1]!.runtime_profile_id, model: "synthetic-model-b" }));
  const profile = (await db.pool.query(`SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default`, [conversation.agent])).rows[0].id;
  await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: conversation.agent, runtime_profile_id: profile, model: "synthetic-model-b" }));
  expect((await accept(proposalId)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT agent_id,runtime_binding FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0])
    .toMatchObject({ agent_id: conversation.agent, runtime_binding: { pinned_model: "synthetic-model-b" } });
});

// ---------------------------------------------------------------------------
// Two levels on the card: a configuration (Agent + runtime profile), then one of its models
// ---------------------------------------------------------------------------

it("two levels: a configuration's reason is given once and every model its picker offers is listed under it; the saved choice is echoed on both levels by acceptance's own check, and concurrent choices bind acceptance to the revision that won", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  await advertiseModels(conversation.hostId, ["default", "opus", "synthetic-model-a", "synthetic-model-b", "synthetic-model-c"]);
  // Another Agent of the Project on the owner's own paired Host, which is offline: its picker would offer the same models,
  // but the whole configuration cannot run it, so it is said once, with no models.
  const offline = await ownerConversation(conversation.hostId);
  const paired = randomUUID();
  await db.pool.query(`INSERT INTO hosts (id,owner_user_id,machine_id,environment_kind,name,kind,status,last_heartbeat_at,capabilities_json,created_at,updated_at)
    SELECT $2,$3,machine_id,'linux_native','Laptop','remote','offline',now()-interval '1 day',capabilities_json,now(),now() FROM hosts WHERE id=$1`, [conversation.hostId, paired, owner]);
  await db.pool.query(`UPDATE agent_runtime_profiles SET execution_host_id=$2 WHERE agent_id=$1 AND is_default`, [offline.agent, paired]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  expect(drafted.modelResult).toMatchObject({ execution: { available_choices: 5, unavailable_choices: 1 } });
  const shown = (await executionOptions(proposalId)).json().data;
  const profile = (await db.pool.query(`SELECT id FROM agent_runtime_profiles WHERE agent_id=$1 AND is_default`, [conversation.agent])).rows[0].id;
  expect(shown.configurations).toEqual([
    expect.objectContaining({ agent_id: conversation.agent, runtime_profile_id: profile, runtime_key: "claude_code", available: true, reason: null, omitted_models: 0,
      models: ["default", "opus", "synthetic-model-a", "synthetic-model-b", "synthetic-model-c"].map((model) => ({ model, name: model })) }),
    expect.objectContaining({ agent_id: offline.agent, available: false, reason: "host_offline", models: [] }),
  ]);
  // The saved choice names both levels: its configuration and its model.
  expect(shown.selected).toEqual({ agent_id: conversation.agent, runtime_profile_id: profile, model: "synthetic-model-a" });
  // A model of a configuration that cannot run it is never chosen; a model its picker does not offer is not offered.
  const offlineProfile = shown.configurations[1].runtime_profile_id;
  for (const [agent, runtimeProfile, model, reason] of [[offline.agent, offlineProfile, "synthetic-model-a", "host_offline"], [conversation.agent, profile, "synthetic-model-x", undefined]] as const) {
    const refused = await action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: agent, runtime_profile_id: runtimeProfile, model });
    expect(refused.statusCode, model).toBe(409);
    expect(refused.json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable", ...(reason ? { reason } : {}) } });
  }
  // Two choices sent at once (two tabs), each of a model other than the one shown: the card takes one at a time — a choice
  // racing another is either saved after it or refused as retryable. A card's revision is its content (`proposalRevisionSql`:
  // payload and summary), not a counter: each saved answer names the revision of the card holding its own choice, the card
  // now holds the choice saved last, and acceptance takes exactly the revision of what the card holds — the revision shown
  // before either and a choice it replaced are refused, so nothing is accepted that the owner was not shown last.
  const select = (model: string) => action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: conversation.agent, runtime_profile_id: profile, model });
  const answers = await Promise.all([select("synthetic-model-b"), select("synthetic-model-c")]);
  const saved = answers.filter((answer) => answer.statusCode === 200).map((answer) => answer.json().data as { card_revision: string; selected: { model: string } });
  for (const answer of answers.filter((answer) => answer.statusCode !== 200)) expect(answer.json().error, answer.body).toMatchObject({ code: "idempotency_in_progress", retryable: true });
  expect(saved.length).toBeGreaterThan(0);
  const current = await cardRevision(proposalId);
  const won = (await executionOptions(proposalId)).json().data.selected.model as string;
  expect(saved.map((answer) => answer.selected.model)).toContain(won);
  // Same content, same revision; another content, another revision — whichever order the two were saved in.
  for (const answer of saved) expect(answer.card_revision === current, answer.selected.model).toBe(answer.selected.model === won);
  expect(shown.card_revision).not.toBe(current);
  for (const stale of [shown.card_revision, ...saved.filter((answer) => answer.selected.model !== won).map((answer) => answer.card_revision)]) {
    expect((await accept(proposalId, stale)).json().error).toMatchObject({ metadata: { code: "proposal_revision_changed" } });
  }
  // Choosing the shown model again restores the shown content, so its revision is the card's again (a counter would have
  // moved on); choosing the winner again brings back the winner's revision. The card is left holding the winner.
  expect((await ok(select("synthetic-model-a"))).card_revision).toBe(shown.card_revision);
  expect(await cardRevision(proposalId)).toBe(shown.card_revision);
  expect((await ok(select(won))).card_revision).toBe(current);
  expect(await cardRevision(proposalId)).toBe(current);
  // A saved binding that is no longer exactly what its configuration offers is not echoed, and acceptance refuses it by
  // the same check: what the card shows as chosen is what can be accepted.
  const card = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [proposalId])).rows[0].payload_json;
  await db.pool.query(`UPDATE proposals SET payload_json=jsonb_set(payload_json,'{runtime_binding,session_config,0,id}','"other-option"') WHERE id=$1`, [proposalId]);
  expect((await executionOptions(proposalId)).json().data.selected).toBeNull();
  const unechoed = await accept(proposalId);
  expect(unechoed.statusCode).toBe(409);
  expect(unechoed.json().error).toMatchObject({ metadata: { code: "gmail_digest_execution_unavailable" } });
  await db.pool.query(`UPDATE proposals SET payload_json=$2::jsonb WHERE id=$1`, [proposalId, JSON.stringify(card)]);
  expect((await accept(proposalId)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT runtime_binding FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0].runtime_binding).toMatchObject({ pinned_model: won });
});

it("ADR 0036 §9: past 200 models of one configuration every model is reached by its keyed cursor, and the saved one is always listed with its configuration", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  // 205 full model ids in the Host's picker; the asking conversation's saved model (synthetic-model-a) comes after them.
  const models = Array.from({ length: 205 }, (_, index) => `synthetic-model-${String(index).padStart(3, "0")}`);
  await advertiseModels(conversation.hostId, models);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const own = (data: { configurations: { agent_id: string; models: { model: string }[]; omitted_models: number; models_cursor: string | null }[] }) =>
    data.configurations.find((c) => c.agent_id === conversation.agent)!;
  const first = (await executionOptions(proposalId)).json().data;
  // The default is the asking conversation's model, beyond the first page: listed with its configuration although past the first 200.
  expect(first.selected).toEqual({ agent_id: conversation.agent, runtime_profile_id: expect.any(String), model: "synthetic-model-a" });
  const listed = own(first);
  expect(listed.models).toHaveLength(201);
  expect(listed.models[0]!.model).toBe("synthetic-model-a");
  expect(listed.models.slice(1).map((m) => m.model)).toEqual(["default", ...models.slice(0, 199)]);
  expect(listed.omitted_models).toBe(7);
  expect(listed.models_cursor).toEqual(expect.any(String));
  // A model removed from the picker before the next page skips nothing after it: the cursor names the model listed last.
  await advertiseModels(conversation.hostId, models.filter((model) => model !== "synthetic-model-010"));
  const more = (selection: { runtime_profile_id: string }, cursor: string) => app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({
    proposal_id: proposalId, models_of: { agent_id: conversation.agent, runtime_profile_id: selection.runtime_profile_id, models_cursor: cursor } }))}` });
  const next = (await more(first.selected, listed.models_cursor!)).json().data;
  expect(next.next_cursor).toBeNull();
  expect(next.card_revision).toBe(first.card_revision);
  expect(next.configurations).toHaveLength(1);
  expect(own(next)).toMatchObject({ omitted_models: 0, models_cursor: null });
  expect(own(next).models.map((m) => m.model)).toEqual([...models.slice(199), "synthetic-model-a"]);
  expect(next.models_restarted).toBeUndefined();
  // The model the cursor continued after (the 200th listed) is itself removed: its old place now names a later model, so
  // the answer lists that configuration's models from the first again — saying so — and none is skipped.
  await advertiseModels(conversation.hostId, models.filter((model) => model !== "synthetic-model-010" && model !== "synthetic-model-198"));
  const restarted = (await more(first.selected, listed.models_cursor!)).json().data;
  expect(restarted.models_restarted).toBe(true);
  const fresh = own(restarted).models.map((m) => m.model);
  expect(fresh[0]).toBe("synthetic-model-a");
  expect(fresh.slice(1)).toEqual(["default", ...models.filter((model) => model !== "synthetic-model-010" && model !== "synthetic-model-198").slice(0, 199)]);
  expect(fresh).toEqual(expect.arrayContaining(["synthetic-model-199", "synthetic-model-200"]));
  expect(own(restarted)).toMatchObject({ omitted_models: 5, models_cursor: expect.any(String) });
  await advertiseModels(conversation.hostId, models.filter((model) => model !== "synthetic-model-010"));
  // A model of the second page is chosen; the card then lists it first wherever it falls, and is accepted on it.
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: conversation.agent, runtime_profile_id: first.selected.runtime_profile_id, model: "synthetic-model-203" }));
  expect(own(chosen).models[0]!.model).toBe("synthetic-model-203");
  expect(own((await executionOptions(proposalId)).json().data).models[0]!.model).toBe("synthetic-model-203");
  expect((await accept(proposalId, chosen.card_revision)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT runtime_binding FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0].runtime_binding).toMatchObject({ pinned_model: "synthetic-model-203" });
});

it("a non-Claude configuration admitted through the public paths: OpenCode on a ModelProvider is chosen, accepted and run in the background on the conversation's own launch, its lease held to the chosen model; Codex CLI on a Provider is never offered", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const hostId = conversation.hostId;
  // The built-in strict Host (seeded `kind = 'server'`) reports an OpenCode copy and its daemon's model-only channel —
  // Host-side and synthetic, as its heartbeat would report them. No OpenCode, daemon or Provider runs here.
  await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,opencode}',$2::jsonb)||'{"model_channel":1}'::jsonb WHERE id=$1`,
    [hostId, JSON.stringify([{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }])]);
  // The Provider and each Profile through the public commands, so Profile admission (`assertBackendModeBinding`, the Host,
  // installation and grant checks) decides what exists: nothing is written around it.
  const made = async (response: ReturnType<typeof action>) => { const r = await response; expect(r.statusCode, r.body).toBe(201); return r.json().data; };
  const provider = await made(action("provider.create", { name: "Synthetic", provider_type: "openai", base_url: "https://models.example/v1",
    openai_compatible_base_url: "https://models.example/v1", api_key: "sk-synthetic-fixture", default_model: "synthetic-provider-default" })) as { id: string };
  const profileOn = async (agent: string, body: Record<string, unknown>) => action("agent.runtime_profile.create", {
    agent_id: agent, name: `${String(body.runtime_key)} on Synthetic`, backend_mode: "model_provider", model_provider_id: provider.id, model_name: "synthetic-provider-a",
    execution_host_id: hostId, workspace_mode: "managed", runtime_installation: "managed:1.0.0", ...body });
  const openCode = await ownerConversation(hostId);
  const openCodeProfile = (await made(profileOn(openCode.agent, { runtime_key: "opencode", is_default: true }))).profile_id as string;
  // Codex CLI cannot be bound to a ModelProvider (its catalog: `cli_profile` only): admission refuses the Profile, and one
  // written around admission (an older row) is listed with that reason, never offered.
  const codex = await ownerConversation(hostId);
  const refusedProfile = await profileOn(codex.agent, { runtime_key: "codex_cli" });
  expect(refusedProfile.statusCode, refusedProfile.body).toBe(422);
  expect(refusedProfile.body).toContain("does not support model_provider mode");
  await db.pool.query(`UPDATE agent_runtime_profiles SET runtime_key='codex_cli',backend_mode='model_provider',model_provider_id=$2,model_name='synthetic-provider-a' WHERE agent_id=$1 AND is_default`, [codex.agent, provider.id]);

  // The built-in Host's in-network proxy listener, as the server sets it when it starts (`providers/proxy/server.ts`).
  setProviderProxyBaseUrlForProcess("http://server:8021", null);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const configurationOf = async (agent: string) =>
    (await executionOptions(proposalId)).json().data.configurations.find((c: { agent_id: string; runtime_key: string }) => c.agent_id === agent && c.runtime_key !== "claude_code");
  expect(await configurationOf(codex.agent)).toMatchObject({ runtime_key: "codex_cli", available: false, reason: "provider_unsupported", models: [] });
  // Its configuration carries the one model its lease is held to, checked as the lease checks it.
  expect(await configurationOf(openCode.agent)).toMatchObject({
    runtime_profile_id: openCodeProfile, runtime_key: "opencode", backend_mode: "model_provider", available: true, reason: null,
    models: [{ model: "synthetic-provider-a", name: null }],
  });
  // What production would refuse is never offered: a Provider without the endpoint its protocol needs, or one not usable
  // here any more.
  await ok(action("provider.update", { provider_id: provider.id, openai_compatible_base_url: null }));
  expect(await configurationOf(openCode.agent)).toMatchObject({ available: false, reason: "provider_endpoint_missing", models: [] });
  await ok(action("provider.update", { provider_id: provider.id, openai_compatible_base_url: "https://models.example/v1", enabled: false }));
  expect(await configurationOf(openCode.agent)).toMatchObject({ available: false, reason: "provider_unavailable" });
  await ok(action("provider.update", { provider_id: provider.id, enabled: true }));
  // ADR 0037: it launches as the conversation launches it, so neither a Host without the model-only channel nor a
  // profile working in a shared Workspace Location keeps it from being offered.
  await db.pool.query(`UPDATE hosts SET capabilities_json=capabilities_json-'model_channel' WHERE id=$1`, [hostId]);
  expect(await configurationOf(openCode.agent)).toMatchObject({ available: true, reason: null });
  const folder = randomUUID(), location = randomUUID();
  await db.pool.query(`INSERT INTO project_folders (id,space_id,project_id,name,kind,status,protected,system_managed,created_at,updated_at) VALUES ($1,$2,$3,'repo','code','active',false,false,now(),now())`, [folder, space, project]);
  await db.pool.query(`INSERT INTO workspace_locations (id,space_id,project_folder_id,execution_host_id,execution_host_kind,display_path,execution_ready,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'server','/workspace/repo',true,'active',now(),now())`, [location, space, folder, hostId]);
  await db.pool.query(`UPDATE agent_runtime_profiles SET workspace_mode='location',workspace_location_id=$2 WHERE id=$1`, [openCodeProfile, location]);
  expect(await configurationOf(openCode.agent)).toMatchObject({ runtime_profile_id: openCodeProfile, available: true, reason: null });
  await db.pool.query(`UPDATE agent_runtime_profiles SET workspace_mode='managed',workspace_location_id=NULL WHERE id=$1`, [openCodeProfile]);

  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: openCode.agent, runtime_profile_id: openCodeProfile, model: "synthetic-provider-a" }));
  expect(chosen.selected).toEqual({ agent_id: openCode.agent, runtime_profile_id: openCodeProfile, model: "synthetic-provider-a" });
  const accepted = await accept(proposalId, chosen.card_revision);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  expect(digest).toMatchObject({ agent_id: openCode.agent, status: "active", runtime_binding: {
    runtime_profile_id: openCodeProfile, runtime_key: "opencode", backend_mode: "model_provider", model_provider_id: provider.id, pinned_model: "synthetic-provider-a", session_config: [] } });

  expect(digest.runtime_binding).toMatchObject({ conversation_launch: true });

  // The scheduler starts it; the dispatcher's own routing resolves the frozen OpenCode profile, and its launch is the
  // conversation's ordinary one: no model-only channel is selected for it.
  const mail = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  const routed = await new PgRouteDecisionRepository(db.pool).routeRun(await loadRunRow(delivery.run_id));
  expect(routed).toMatchObject({ runtime_profile_id: openCodeProfile, runtime_key: "opencode" });
  const runRow = await loadRunRow(delivery.run_id);
  expect(runRow.contract_snapshot_json).toMatchObject({ workflow_input_json: { gmail_digest: { kind: "application", pinned_model: "synthetic-provider-a" } } });
  expect(JSON.stringify(runRow.contract_snapshot_json)).not.toContain("model_channel");
  await db.pool.query(`UPDATE hosts SET capabilities_json=capabilities_json||'{"model_channel":1}'::jsonb WHERE id=$1`, [hostId]);
  expect(await selectModelChannelLaunch(db.pool, hostId, runRow, true)).toBeNull();
  const fullReads = () => google.calls.filter((c) => c.url.includes("format=full")).length;

  // Late: the launch's nonce is bound, but its lease has not bound a model yet.
  const { call, relaunch, launchId } = await launch(null, delivery.run_id, hostId, "synthetic-provider-a");
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(409);
  // Another model bound for the launch (a Provider default that moved): nothing either — nothing switches silently.
  await recordRemoteRunBackend(db.pool, delivery.run_id, { provider_id: provider.id, model: "synthetic-provider-default" }, space);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(409);
  expect(fullReads()).toBe(0);
  // The lease itself, built as the Host adapter builds it for this Run on ordinary egress: held to the chosen model,
  // refused before any lease once the profile names another one.
  const leases = new ProviderProxyLeaseRegistry();
  const allow = async () => ({ status: "allow" as const, policy_decision_record_id: null });
  const lease = async () => {
    const run = await loadRunRow(delivery.run_id);
    const bound = await resolveRemoteRunBinding(db.pool, run);
    expect(bound).toMatchObject({ provider_id: provider.id });
    return buildRemoteProviderBinding({ config, run, hostId, runtimeKey: "opencode", binding: bound!, scope: await resolveRuntimeProfileScope(db.pool, run, null),
      ttlSeconds: 60, leaseRegistry: leases, db: db.pool, enforcer: allow as never });
  };
  await db.pool.query(`UPDATE runs SET runtime_profile_snapshot_json=runtime_profile_snapshot_json||'{"model_name":"synthetic-provider-default"}'::jsonb WHERE id=$1`, [delivery.run_id]);
  await expect(lease()).rejects.toMatchObject({ code: "gmail_application_model_required" });
  expect(leases.size()).toBe(0);
  await db.pool.query(`UPDATE runs SET runtime_profile_snapshot_json=runtime_profile_snapshot_json||'{"model_name":"synthetic-provider-a"}'::jsonb WHERE id=$1`, [delivery.run_id]);
  const binding = await lease();
  try {
    expect(binding.used_model).toBe("synthetic-provider-a");
    expect(binding.model_channel ?? null).toBeNull();
    // A request of an earlier launch is never admitted on a later one's lease.
    const earlier = launchId();
    await relaunch();
    await recordRemoteRunBackend(db.pool, delivery.run_id, { provider_id: provider.id, model: binding.used_model }, space);
    expect((await call("source.gmail.digest.read", {}, earlier)).httpStatus).toBe(409);
    expect(fullReads()).toBe(0);
    const read = await call("source.gmail.digest.read", {});
    expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
    expect((read.body as { data: { items: { id: string }[] } }).data.items.map((item) => item.id)).toEqual(mail.map((m) => m.id));
    expect(await readLogs(delivery.run_id)).toBe(1);
  } finally {
    binding.revoke();
  }
});

/** An OpenCode-on-ModelProvider automation on the built-in strict Host, confirmed through the public paths (as the §9 case). */
async function providerAutomation() {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const hostId = conversation.hostId;
  await db.pool.query(`UPDATE hosts SET capabilities_json=jsonb_set(capabilities_json,'{installations,opencode}',$2::jsonb)||'{"model_channel":1}'::jsonb WHERE id=$1`,
    [hostId, JSON.stringify([{ id: "managed:1.0.0", version: "1.0.0", logged_in: true, options: null, health_check_protocol: "acp" }])]);
  setProviderProxyBaseUrlForProcess("http://server:8021", null);
  const created = await action("provider.create", { name: "Synthetic", provider_type: "openai", base_url: "https://models.example/v1",
    openai_compatible_base_url: "https://models.example/v1", api_key: "sk-synthetic-fixture", default_model: "synthetic-provider-default" });
  expect(created.statusCode, created.body).toBe(201);
  const provider = created.json().data.id as string;
  const openCode = await ownerConversation(hostId);
  const profile = await action("agent.runtime_profile.create", { agent_id: openCode.agent, name: "OpenCode on Synthetic", backend_mode: "model_provider", model_provider_id: provider,
    model_name: "synthetic-provider-a", execution_host_id: hostId, workspace_mode: "managed", runtime_installation: "managed:1.0.0", runtime_key: "opencode", is_default: true });
  expect(profile.statusCode, profile.body).toBe(201);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, conversation.run, space, { effects: ["interview"] }, randomUUID());
  const proposalId = String(drafted.modelResult.proposal_id);
  const chosen = await ok(action("source.gmail.application_updates.select_execution", { proposal_id: proposalId, agent_id: openCode.agent,
    runtime_profile_id: profile.json().data.profile_id, model: "synthetic-provider-a" }));
  expect((await accept(proposalId, chosen.card_revision)).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
  expect(digest.runtime_binding).toMatchObject({ backend_mode: "model_provider", pinned_model: "synthetic-provider-a" });
  return { connectionId, hostId, provider, digest, run: conversation.run };
}

it("ADR 0036 §11: an ordinary launch never resumes the vendor session an isolated automation launch held — it is refused before the frame and only that session retired", async () => {
  const { connectionId, hostId, digest } = await providerAutomation();
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  await new PgRouteDecisionRepository(db.pool).routeRun(await loadRunRow(delivery.run_id));
  const automation = await loadRunRow(delivery.run_id);
  // The automation's isolated launch left its session (with the mail it read) as the execution conversation's pointer.
  const isolatedLaunch = randomUUID();
  expect(await new PgRunRepository(db.pool, config).markRunRunning({ run_id: automation.id, space_id: space, started_at: new Date().toISOString() })).not.toBeNull();
  expect(await new PgRunRepository(db.pool, config).bindAttemptLaunch({ space_id: space, run_id: automation.id, launch_id: isolatedLaunch, expected_launch_id: null,
    isolation: { host_id: hostId, host_kind: "server", egress_profile: "none", sandbox_mode: "read_write", model_channel: "provider_lease" } as never })).toBe(true);
  await db.pool.query(`UPDATE host_threads SET vendor_session_id='vendor-mail',vendor_session_launch_id=$2,status='active' WHERE id=$1`, [automation.host_task_thread_id, isolatedLaunch]);
  // A Run of that conversation admitted to resume it on a launch with network (as code before this check admitted one):
  // the launch refuses it before any frame, and retires exactly that session.
  const ordinary = randomUUID();
  await seedRun(db.pool, { id: ordinary, space, owner, agent: automation.agent_id!, version: automation.agent_version_id!, existingAgent: true, now: new Date().toISOString() });
  await db.pool.query(`UPDATE runs SET session_id=$2,host_task_thread_id=$3,runtime_key='opencode',instructed_by_user_id=$4 WHERE id=$1`, [ordinary, automation.session_id, automation.host_task_thread_id, owner]);
  class Sink implements HostFrameSink { sent: Record<string, unknown>[] = []; send(frame: Record<string, unknown>) { this.sent.push(frame); } close() {} }
  const registry = new HostConnectionRegistry(), sink = new Sink();
  registry.registerConnection(hostId, sink);
  const result = await executeRemoteHostCliAdapter({ run: await loadRunRow(ordinary), prompt: "What did you find?", model: null, resume_session_id: "vendor-mail" }, hostId, null,
    { connectionRegistry: registry, config, db: db.pool, bindings: NO_PROVIDER_BINDINGS });
  expect(result).toMatchObject({ success: false, error_code: "isolated_session_resume_refused" });
  expect(sink.sent.filter((frame) => frame.type === "launch")).toEqual([]);
  expect((await db.pool.query(`SELECT vendor_session_id,vendor_session_launch_id,retired_vendor_session_ids FROM host_threads WHERE id=$1`, [automation.host_task_thread_id])).rows[0])
    .toEqual({ vendor_session_id: null, vendor_session_launch_id: null, retired_vendor_session_ids: ["vendor-mail"] });
  // A retry of that Run, its frozen session unchanged: the pointer that traced the session to the isolated launch is gone
  // (the automation started it fresh, resuming none), so nothing on record says "held" any more — it is still refused,
  // being neither the thread's current session nor this Run's own, and still before any frame.
  const retry = await executeRemoteHostCliAdapter({ run: await loadRunRow(ordinary), prompt: "What did you find?", model: null, resume_session_id: "vendor-mail" }, hostId, null,
    { connectionRegistry: registry, config, db: db.pool, bindings: NO_PROVIDER_BINDINGS });
  expect(retry).toMatchObject({ success: false, error_code: "resume_session_unconfirmed" });
  expect(sink.sent.filter((frame) => frame.type === "launch")).toEqual([]);
  expect((await db.pool.query(`SELECT retired_vendor_session_ids FROM host_threads WHERE id=$1`, [automation.host_task_thread_id])).rows[0].retired_vendor_session_ids).toEqual(["vendor-mail"]);
});

it("ADR 0036 §13: a parked Run's same attempt relaunched still resumes its session through the Host adapter; a pointer in another directory is refused before any frame", async () => {
  const { connectionId, hostId, digest } = await providerAutomation();
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const automation = await loadRunRow((await runningDelivery(digest.id)).run_id);
  const thread = automation.host_task_thread_id!;
  const runs = new PgRunRepository(db.pool, config);
  const ordinaryRun = async () => {
    const id = randomUUID();
    await seedRun(db.pool, { id, space, owner, agent: automation.agent_id!, version: automation.agent_version_id!, existingAgent: true, now: new Date().toISOString() });
    await db.pool.query(`UPDATE runs SET session_id=$2,host_task_thread_id=$3,runtime_key='opencode',instructed_by_user_id=$4,model_override_json='{"host_thread":{}}'::jsonb WHERE id=$1`,
      [id, automation.session_id, thread, owner]);
    // Its open attempt, as a running Run has one.
    await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [id]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, id]);
    return id;
  };
  // The directory the adapter gives this Agent's unbound OpenCode launch (`NO_PROVIDER_BINDINGS`: the Agent container).
  const ambient = `agents/${automation.agent_id}/agent/${automation.agent_id}/opencode/ambient`;
  const open = (profile_key: string) => ({ host_id: hostId, host_kind: "server", egress_profile: "default", sandbox_mode: "read_write", profile_key }) as never;
  // A daemon whose earlier launch of the attempt has exited: it confirms a `terminate` by reporting that launch complete.
  class Sink implements HostFrameSink {
    sent: Record<string, unknown>[] = [];
    constructor(private readonly registry: HostConnectionRegistry) {}
    send(frame: Record<string, unknown>) {
      this.sent.push(frame);
      if (frame.type === "terminate") queueMicrotask(() => this.registry.receiveComplete(hostId, String(frame.run_id), { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)));
    }
    close() {}
  }
  const launch = async (runId: string, resume: string) => {
    const registry = new HostConnectionRegistry(), sink = new Sink(registry);
    registry.registerConnection(hostId, sink);
    const execution = executeRemoteHostCliAdapter({ run: await loadRunRow(runId), prompt: "Continue.", model: null, resume_session_id: resume }, hostId, null,
      { connectionRegistry: registry, config, db: db.pool, bindings: NO_PROVIDER_BINDINGS });
    const ended = await Promise.race([vi.waitUntil(() => sink.sent.some((f) => f.type === "launch"), { timeout: 30000 }).then(() => null), execution]);
    const frame = sink.sent.find((f) => f.type === "launch");
    if (frame) { registry.receiveComplete(hostId, runId, { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)); await execution.catch(() => undefined); }
    return { ended, frame };
  };
  // A networked launch parked on a review in the session it started (the pointer names nothing yet).
  const parked = await ordinaryRun();
  const reporting = randomUUID();
  expect(await runs.bindAttemptLaunch({ space_id: space, run_id: parked, launch_id: reporting, expected_launch_id: null, isolation: open(ambient) })).toBe(true);
  await db.pool.query(`UPDATE runs SET status='waiting_for_review' WHERE id=$1`, [parked]);
  await runs.recordParkedHostThreadSession({ run_id: parked, space_id: space, vendor_session_id: "vendor-parked", launch_id: reporting });
  await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [parked]);
  // Its resume relaunched the same attempt (a new nonce replaced the reporting one) and failed before parking again.
  expect(await runs.bindAttemptLaunch({ space_id: space, run_id: parked, launch_id: randomUUID(), expected_launch_id: reporting, isolation: open(ambient) })).toBe(true);
  // The retry is not refused: its launch frame leaves, and nothing was excluded.
  const retry = await launch(parked, "vendor-parked");
  expect(retry.ended, JSON.stringify(retry.ended)?.slice(0, 800)).toBeNull();
  expect(retry.frame).toBeDefined();
  expect((await db.pool.query(`SELECT retired_vendor_session_ids FROM host_threads WHERE id=$1`, [thread])).rows[0].retired_vendor_session_ids).toEqual([]);
  // A pointer a launch recorded in another directory (here the channel-less ModelProvider one from before the split): a
  // Run admitted to resume it is refused before any frame, and only that session excluded.
  const earlier = await ordinaryRun(), before = randomUUID();
  expect(await runs.bindAttemptLaunch({ space_id: space, run_id: earlier, launch_id: before, expected_launch_id: null,
    isolation: open(`agents/${automation.agent_id}/agent/${automation.agent_id}/opencode/prov-1`) })).toBe(true);
  await db.pool.query(`UPDATE host_threads SET vendor_session_id='vendor-shared-dir',vendor_session_launch_id=$2,status='active' WHERE id=$1`, [thread, before]);
  const queued = await ordinaryRun();
  const refused = await launch(queued, "vendor-shared-dir");
  expect(refused.frame).toBeUndefined();
  expect(refused.ended).toMatchObject({ success: false, error_code: "resume_session_unconfirmed" });
  expect((await db.pool.query(`SELECT vendor_session_id,retired_vendor_session_ids FROM host_threads WHERE id=$1`, [thread])).rows[0])
    .toEqual({ vendor_session_id: null, retired_vendor_session_ids: ["vendor-shared-dir"] });
});

it("ADR 0036 §14: a reset that commits after the adapter's early check but before its bind stops the parked Run's resume before any launch frame", async () => {
  const { connectionId, hostId, digest } = await providerAutomation();
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const automation = await loadRunRow((await runningDelivery(digest.id)).run_id);
  const thread = automation.host_task_thread_id!;
  const runs = new PgRunRepository(db.pool, config);
  const parked = randomUUID();
  await seedRun(db.pool, { id: parked, space, owner, agent: automation.agent_id!, version: automation.agent_version_id!, existingAgent: true, now: new Date().toISOString() });
  await db.pool.query(`UPDATE runs SET session_id=$2,host_task_thread_id=$3,runtime_key='opencode',instructed_by_user_id=$4,model_override_json='{"host_thread":{}}'::jsonb,status='running' WHERE id=$1`,
    [parked, automation.session_id, thread, owner]);
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, parked]);
  const ambient = `agents/${automation.agent_id}/agent/${automation.agent_id}/opencode/ambient`;
  const reporting = randomUUID();
  expect(await runs.bindAttemptLaunch({ space_id: space, run_id: parked, launch_id: reporting, expected_launch_id: null,
    isolation: { host_id: hostId, host_kind: "server", egress_profile: "default", sandbox_mode: "read_write", profile_key: ambient } as never })).toBe(true);
  await db.pool.query(`UPDATE runs SET status='waiting_for_review' WHERE id=$1`, [parked]);
  await runs.recordParkedHostThreadSession({ run_id: parked, space_id: space, vendor_session_id: "vendor-parked", launch_id: reporting });
  await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [parked]);
  // The resume first stops the attempt's earlier launch; while it does, a reset of this session commits.
  class Sink implements HostFrameSink {
    sent: Record<string, unknown>[] = [];
    constructor(private readonly registry: HostConnectionRegistry) {}
    send(frame: Record<string, unknown>) {
      this.sent.push(frame);
      if (frame.type === "terminate") {
        void new PgHostThreadRepository(db.pool).excludeVendorSession(thread, "vendor-parked")
          .then(() => this.registry.receiveComplete(hostId, String(frame.run_id), { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)));
      }
    }
    close() {}
  }
  const registry = new HostConnectionRegistry(), sink = new Sink(registry);
  registry.registerConnection(hostId, sink);
  const execution = executeRemoteHostCliAdapter({ run: await loadRunRow(parked), prompt: "Continue.", model: null, resume_session_id: "vendor-parked" }, hostId, null,
    { connectionRegistry: registry, config, db: db.pool, bindings: NO_PROVIDER_BINDINGS });
  const ended = await Promise.race([vi.waitUntil(() => sink.sent.some((f) => f.type === "launch"), { timeout: 30000 }).then(() => null), execution]);
  const frame = sink.sent.find((f) => f.type === "launch");
  if (frame) { registry.receiveComplete(hostId, parked, { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)); await execution.catch(() => undefined); }
  expect(sink.sent.some((f) => f.type === "terminate")).toBe(true);
  expect(frame).toBeUndefined();
  expect(ended).toMatchObject({ success: false, error_code: "resume_session_unconfirmed" });
  // Nothing was bound: the attempt still carries the reporting launch's nonce.
  expect((await db.pool.query(`SELECT launch_id FROM run_attempts WHERE run_id=$1`, [parked])).rows[0].launch_id).toBe(reporting);
});

it("ADR 0036 §15: a park a launch reports after a Host reset of its Agent never resumes through the Host adapter; a launch bound after the reset parks and resumes", async () => {
  const { connectionId, hostId, digest } = await providerAutomation();
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const automation = await loadRunRow((await runningDelivery(digest.id)).run_id);
  const thread = automation.host_task_thread_id!;
  const runs = new PgRunRepository(db.pool, config);
  const ambient = `agents/${automation.agent_id}/agent/${automation.agent_id}/opencode/ambient`;
  /** A running Run of the automation's Agent on its thread whose open attempt the real bind launched. */
  const launchedRun = async () => {
    const id = randomUUID(), launchId = randomUUID();
    await seedRun(db.pool, { id, space, owner, agent: automation.agent_id!, version: automation.agent_version_id!, existingAgent: true, now: new Date().toISOString() });
    await db.pool.query(`UPDATE runs SET session_id=$2,host_task_thread_id=$3,runtime_key='opencode',instructed_by_user_id=$4,model_override_json='{"host_thread":{}}'::jsonb,status='running' WHERE id=$1`,
      [id, automation.session_id, thread, owner]);
    await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())`, [randomUUID(), space, id]);
    expect(await runs.bindAttemptLaunch({ space_id: space, run_id: id, launch_id: launchId, expected_launch_id: null,
      isolation: { host_id: hostId, host_kind: "server", egress_profile: "default", sandbox_mode: "read_write", profile_key: ambient } as never })).toBe(true);
    return { id, launchId };
  };
  /** The orchestrator parks the Run in the session its launch reported, once the adapter returned. */
  const park = async (run: { id: string; launchId: string }, session: string) => {
    await db.pool.query(`UPDATE runs SET status='waiting_for_review' WHERE id=$1`, [run.id]);
    await runs.recordParkedHostThreadSession({ run_id: run.id, space_id: space, vendor_session_id: session, launch_id: run.launchId });
    await db.pool.query(`UPDATE runs SET status='running' WHERE id=$1`, [run.id]);
  };
  class Sink implements HostFrameSink {
    sent: Record<string, unknown>[] = [];
    constructor(private readonly registry: HostConnectionRegistry) {}
    send(frame: Record<string, unknown>) {
      this.sent.push(frame);
      if (frame.type === "terminate") queueMicrotask(() => this.registry.receiveComplete(hostId, String(frame.run_id), { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)));
    }
    close() {}
  }
  const resume = async (runId: string, session: string) => {
    const registry = new HostConnectionRegistry(), sink = new Sink(registry);
    registry.registerConnection(hostId, sink);
    const execution = executeRemoteHostCliAdapter({ run: await loadRunRow(runId), prompt: "Continue.", model: null, resume_session_id: session }, hostId, null,
      { connectionRegistry: registry, config, db: db.pool, bindings: NO_PROVIDER_BINDINGS });
    const ended = await Promise.race([vi.waitUntil(() => sink.sent.some((f) => f.type === "launch"), { timeout: 30000 }).then(() => null), execution]);
    const frame = sink.sent.find((f) => f.type === "launch");
    if (frame) { registry.receiveComplete(hostId, runId, { exit_code: 0, timed_out: false, error: null }, String(frame.launch_id)); await execution.catch(() => undefined); }
    return { ended, frame };
  };
  // The Run's launch is still reporting when a reset of its Agent's state on this Host is admitted (and settled).
  const early = await launchedRun();
  await db.pool.query(`INSERT INTO host_command_intents (id,space_id,host_id,user_id,agent_id,kind,scope_key,status,frozen_json,effect_json,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,'agent_host_state_reset',$6,'succeeded','{}'::jsonb,'{}'::jsonb,now(),now())`,
    [randomUUID(), space, hostId, owner, automation.agent_id, randomUUID().replace(/-/g, "")]);
  // Only then is the park recorded; even with that session's retirement undone, its launch's record refuses it.
  await park(early, "vendor-late");
  expect((await db.pool.query(`SELECT retired_vendor_session_ids FROM host_threads WHERE id=$1`, [thread])).rows[0].retired_vendor_session_ids).toEqual(["vendor-late"]);
  await db.pool.query(`UPDATE host_threads SET retired_vendor_session_ids='[]'::jsonb WHERE id=$1`, [thread]);
  const refused = await resume(early.id, "vendor-late");
  expect(refused.frame).toBeUndefined();
  expect(refused.ended).toMatchObject({ success: false, error_code: "resume_session_unconfirmed" });
  expect((await db.pool.query(`SELECT launch_id FROM run_attempts WHERE run_id=$1`, [early.id])).rows[0].launch_id).toBe(early.launchId);
  // A Run launched after the reset carries the new generation: its park resumes and its frame leaves.
  const later = await launchedRun();
  await park(later, "vendor-after");
  const resumed = await resume(later.id, "vendor-after");
  expect(resumed.ended, JSON.stringify(resumed.ended)?.slice(0, 800)).toBeNull();
  expect(resumed.frame).toMatchObject({ type: "launch" });
  expect((await db.pool.query(`SELECT retired_vendor_session_ids FROM host_threads WHERE id=$1`, [thread])).rows[0].retired_vendor_session_ids).toEqual(["vendor-late"]);
});

// ---------------------------------------------------------------------------
// Regressions of the fourth review of ADR 0034 (Codex and Antigravity, one or more per finding)
// ---------------------------------------------------------------------------

const fullFetches = () => google.calls.filter((c) => /\/messages\/[0-9a-f]+\?/.test(c.url) && new URL(c.url).searchParams.get("format") === "full").length;
const auditRows = async (runId: string) => (await db.pool.query(`SELECT count(*)::int AS n FROM gmail_read_audit_events WHERE run_id=$1`, [runId])).rows[0].n as number;

it("lets a launch cite only mail released to it: after a relaunch an earlier launch's read admits no fact or flag, and success leaves that mail pending", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, tool, relaunch, loadRun } = await launch(run, runId, hostId);
  const before = await appRow(eth);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  // The Run is relaunched; the new launch runs on the chosen configuration but never read the mail itself.
  await relaunch();
  const fact = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: 1,
    source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect: { kind: "status", status: "interview" } });
  expect(fact.httpStatus).toBe(404);
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "unclear_fact" }))).toContain("gmail_digest_message_unknown");
  expect(await appRow(eth)).toEqual(before);
  // A successful finish of the new launch does not settle mail only the earlier launch had: it waits for the next delivery.
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [runId]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), "Nothing recorded.", async () => ({ id: "reply" }))).toEqual({ id: "reply" });
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
});

it("checks the request's own launch before every Gmail send: a relaunch mid-page stops the read before its next message", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 3);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, relaunch, launchId } = await launch(run, runId, hostId);
  const first = launchId();
  const held = holdGmailMessages();
  const reading = call("source.gmail.digest.read", {}, first);
  await held.fetching;
  await relaunch();
  held.open();
  const refused = await reading;
  expect(refused.httpStatus).toBe(409);
  expect(JSON.stringify(refused.body)).toContain("gmail_digest_runtime_changed");
  // Only the message already in flight was requested; none after the relaunch.
  expect(fullFetches()).toBe(1);
  expect(await readLogs(runId)).toBe(0);
});

it("keeps the release inside the read's budget: a release waiting on a lock past it, or one whose caller went away, commits no audit, log or progress", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  const nothingCommitted = async () => {
    expect(await readLogs(runId)).toBe(0);
    expect(await auditRows(runId)).toBe(0);
    expect((await db.pool.query(`SELECT message_count,read_complete FROM gmail_digest_deliveries WHERE run_id=$1`, [runId])).rows[0]).toEqual({ message_count: 0, read_complete: false });
  };
  const blocker = await db.pool.connect();
  try {
    // The page is fetched, then its release waits for the Run FOR UPDATE held by another transaction.
    __setGmailDigestReadBudgetForTests(1_500);
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [runId]);
    let started = Date.now();
    const late = await call("source.gmail.digest.read", {});
    expect(late.httpStatus, JSON.stringify(late.body)).not.toBe(200);
    expect(JSON.stringify(late.body)).not.toContain(BODY_MARK);
    expect(Date.now() - started).toBeLessThan(3_000);
    await blocker.query("COMMIT");
    await nothingCommitted();
    // The caller goes away while the release waits: it is cancelled at once, long before the budget ends.
    __setGmailDigestReadBudgetForTests(null);
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [runId]);
    const caller = new AbortController();
    started = Date.now();
    const leaving = call("source.gmail.digest.read", {}, undefined, caller.signal);
    await until(async () => await lockWaiters() >= 1, "the release to wait for the Run");
    caller.abort();
    const gone = await leaving;
    expect(gone.httpStatus).not.toBe(200);
    expect(Date.now() - started).toBeLessThan(5_000);
    await blocker.query("COMMIT");
    await nothingCommitted();
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
  }
  // Nothing advanced: the same first page is read and released normally afterwards.
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(await readLogs(runId)).toBe(1);
});

it("holds the whole release to the read's absolute deadline: lock waits one after another end at it, not each at the time left when the release began", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { id: deliveryId, run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  const runLock = await db.pool.connect(), deliveryLock = await db.pool.connect();
  let freeRun: NodeJS.Timeout | undefined;
  try {
    // The release first waits for the Run, held for most of the budget; then for its delivery, held past it.
    // Each wait alone fits the time left when the release began; together they would overrun the deadline.
    __setGmailDigestReadBudgetForTests(3_000);
    await runLock.query("BEGIN");
    await runLock.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [runId]);
    await deliveryLock.query("BEGIN");
    await deliveryLock.query("SELECT id FROM gmail_digest_deliveries WHERE id=$1 FOR SHARE", [deliveryId]);
    const started = Date.now();
    freeRun = setTimeout(() => { void runLock.query("COMMIT"); }, 2_200);
    const late = await call("source.gmail.digest.read", {});
    const elapsed = Date.now() - started;
    expect(late.httpStatus, JSON.stringify(late.body)).not.toBe(200);
    expect(JSON.stringify(late.body)).not.toContain(BODY_MARK);
    // It got past the Run's lock, and ended at the deadline instead of a second full wait for the delivery.
    expect(elapsed).toBeGreaterThanOrEqual(2_100);
    expect(elapsed).toBeLessThan(4_200);
    expect(await lockWaiters()).toBe(0);
  } finally {
    clearTimeout(freeRun);
    for (const client of [runLock, deliveryLock]) { await client.query("ROLLBACK").catch(() => undefined); client.release(); }
  }
  expect(await readLogs(runId)).toBe(0);
  expect(await auditRows(runId)).toBe(0);
  expect((await db.pool.query(`SELECT message_count,read_complete FROM gmail_digest_deliveries WHERE id=$1`, [deliveryId])).rows[0]).toEqual({ message_count: 0, read_complete: false });
  // The release's connection went back clean: the same page is released normally afterwards.
  __setGmailDigestReadBudgetForTests(null);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  expect(await readLogs(runId)).toBe(1);
});

it("cancels a release whose caller went away while its backend marker was being read, before any lock wait", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  // The caller aborts exactly while the release transaction reads its backend marker (on the audit pool, which
  // only the release gate and policy audit use; only the release reads `pg_backend_pid()` there).
  const caller = new AbortController();
  let armed = true;
  const audit = getOperationAuditPool(config.databaseUrl!);
  const connect = audit.connect.bind(audit) as () => Promise<PoolClient>;
  // The pool hands a released client out again: wrap each one once, around its own query, never around the spy.
  const wrapped = new WeakSet<object>();
  const watched = async () => {
    const client = await connect();
    if (wrapped.has(client)) return client;
    wrapped.add(client);
    const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
    vi.spyOn(client, "query").mockImplementation(((...args: unknown[]) => {
      const pending = query(...args);
      if (armed && typeof args[0] === "string" && args[0].includes("pg_backend_pid()")) { armed = false; caller.abort(); }
      return pending;
    }) as never);
    return client;
  };
  // `pool.query` (the policy audit's) checks a client out through `connect(callback)`: answer that form too,
  // or the call never gets its connection and the request waits forever.
  vi.spyOn(audit, "connect").mockImplementation(((callback?: (error: Error | undefined, client?: PoolClient, done?: (release?: unknown) => void) => void) => {
    const checkout = watched();
    if (typeof callback !== "function") return checkout;
    checkout.then((client) => callback(undefined, client, (release) => client.release(release as boolean)), (error: Error) => callback(error));
    return undefined;
  }) as never);
  const blocker = await db.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [runId]);
    const started = Date.now();
    const gone = await call("source.gmail.digest.read", {}, undefined, caller.signal);
    expect(armed).toBe(false);
    expect(gone.httpStatus).not.toBe(200);
    // The release itself stopped waiting for the Run long before the 55 s budget, not only its caller.
    await until(async () => await lockWaiters() === 0, "the release to stop waiting", 3_000);
    expect(Date.now() - started).toBeLessThan(5_000);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
  }
  expect(await readLogs(runId)).toBe(0);
  expect(await auditRows(runId)).toBe(0);
});

it("routes an older rule to the shared card of a linked twin pair and refuses another shared match", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["contact"]);
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding-'project_contacts'-'correspondence_progress' WHERE id=$1`, [digest.id]);
  const appId = await application("Example University", "Chemistry");
  const email = "advisor@uni.example";
  const add = async (name: string, shared: boolean) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO plugin_phd_application.application_contacts(space_id,user_id,project_id,id,name,role,email,project_shared)
      VALUES($1,$2,$3,$4,$5,'supervisor',$6,$7)`, [space, owner, project, id, name, email, shared]);
    await db.pool.query(`INSERT INTO plugin_phd_application.application_contact_links(space_id,user_id,project_id,contact_id,application_id)
      VALUES($1,$2,$3,$4,$5)`, [space, owner, project, id, appId]);
    return id;
  };
  const sharedId = await add("Advisor", true);
  const privateId = await add(" advisor ", false);
  const [first, second, newCorrespondent] = await newMail(connectionId, digest.id, 3);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const worker = await launch(run, (await runningDelivery(digest.id)).run_id, hostId);
  expect((await worker.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (mail: Mail, address = email) => worker.call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: appId, expected_revision: (await appRow(appId)).revision,
    source: { kind: "gmail", message_id: mail.id, received_at: iso(mail.at) }, effect: { kind: "contact", direction: "inbound", email: address },
  });
  const denied = await worker.call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: appId, expected_revision: (await appRow(appId)).revision,
    source: { kind: "gmail", message_id: first!.id, received_at: iso(first!.at) },
    effect: { kind: "contact", direction: "inbound", email, progress: { topics:["funding_unavailable"] } },
  });
  expect(denied.httpStatus).toBe(404);
  const flagConflict = (mail: Mail) => worker.tool("source.gmail.application_updates.flag", {message_id: mail.id, reason: "conflict", candidate_application_ids: [appId]});
  expect(await flagConflict(first!)).toMatchObject({ok: false, error: "gmail_application_conflict_unverified"});
  expect((await apply(first!)).body).toMatchObject({ data: { outcome: "recorded", replayed: false } });
  expect((await apply(first!)).body).toMatchObject({ data: { outcome: "recorded", replayed: true } });
  await add("Other Advisor", true);
  expect((await apply(second!)).body).toMatchObject({ data: { outcome: "conflict", reason: "ambiguous_contact" } });
  expect(await flagConflict(second!)).toMatchObject({ok: true, status: "review"});
  const events = await db.pool.query("SELECT contact_id FROM plugin_phd_application.application_contact_events WHERE contact_id=ANY($1::text[])", [[sharedId, privateId]]);
  expect(events.rows).toEqual([{ contact_id: sharedId }]);
  const newEmail = "another@uni.example";
  expect((await apply(newCorrespondent!, newEmail)).body).toMatchObject({ data: { outcome: "recorded" } });
  expect((await db.pool.query("SELECT project_shared FROM plugin_phd_application.application_contacts WHERE project_id=$1 AND email=$2",
    [project, newEmail])).rows).toEqual([{ project_shared: false }]);
});

it("records ordinary and automatic correspondence without a status update and keeps unmatched replies for the owner", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const change = await proposeGmailApplicationUpdates(db.pool, config, run, space, { effects: ["interview", "contact"] }, randomUUID());
  const changeId = String(change.modelResult.proposal_id);
  const rule = async () => (await db.pool.query(`SELECT proposal_id,grant_id,effects,runtime_binding FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(await rule()).toMatchObject({ proposal_id: digest.proposal_id, effects: ["interview"] });
  expect((await accept(changeId)).statusCode).toBe(200);
  expect(await rule()).toMatchObject({ proposal_id: changeId, grant_id: digest.grant_id, effects: ["interview", "contact"], runtime_binding: { sent_from: digest.runtime_binding.sent_from } });
  const appId = await application("ETH Zurich", "PhD in Computer Science");
  const sentFrom = Date.parse(digest.runtime_binding.sent_from);
  expect(sentFrom).toBe(new Date(digest.covered_until).getTime());
  const email = "supervisor@uni.example";
  const contactId = randomUUID();
  await db.pool.query(`INSERT INTO plugin_phd_application.application_contacts(space_id,user_id,project_id,id,name,role,email,project_shared)
    VALUES ($1,$2,$3,$4,'Existing supervisor','supervisor',$5,false)`, [space, owner, project, contactId, email]);
  deliver({ at: sentFrom - 1000, labels: ["SENT"] });
  const sent = deliver({ at: sentFrom, labels: ["SENT", "INBOX"], from: "owner@gmail.example", to: email });
  const reply = deliver({ at: sentFrom + 1, from: email, body: "Our funded places are filled this year.", headers: [{ name: "In-Reply-To", value: "<inquiry@example.test>" }] });
  const automatic = deliver({ at: sentFrom + 2, from: email, body: "I am out of the office.", headers: [{ name: "Auto-Submitted", value: "auto-replied; owner-email=supervisor@uni.example" }] });
  const unmatched = deliver({ at: sentFrom + 3, from: "researcher@other.example", subject: "Re: prospective PhD", body: "Please check our funding website." });
  deliver({ at: sentFrom, labels: ["SENT", "DRAFT"] });
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  expect((await items(digest.id)).map((item) => item.google_message_id)).toEqual([sent.id, reply.id, automatic.id, unmatched.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, tool, loadRun } = await launch(run, runId, hostId);
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(read.body).toMatchObject({ data: { items: [
    { id: sent.id, direction: "sent", to: email }, { id: reply.id, from: email, reply: true },
    { id: automatic.id, automatic_reply: true }, { id: unmatched.id },
  ] } });
  const before = await appRow(appId);
  const apply = (message: Mail, effect: Record<string, unknown>, revision: number) => call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: appId, expected_revision: revision,
    source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect,
  });
  expect((await apply(sent, { kind: "status", status: "interview" }, before.revision)).httpStatus).toBe(404);
  expect((await apply(sent, { kind: "contact", email, direction: "inbound" }, before.revision)).httpStatus).toBe(404);
  // A new card cannot silently reduce all correspondence to a generic event.
  expect((await apply(sent, { kind: "contact", email, direction: "outbound" }, before.revision)).httpStatus).toBe(404);
  const outbound = { kind: "contact", email, direction: "outbound", progress: "correspondence_only", name: "A. Supervisor", role: "supervisor" };
  const first = await apply(sent, outbound, before.revision);
  expect(first.httpStatus, JSON.stringify(first.body)).toBe(200);
  expect(first.body).toMatchObject({ data: { effect: "contact", outcome: "recorded", after: "outbound", revision: before.revision + 1 } });
  const replay = await apply(sent, outbound, before.revision);
  expect(replay.body).toMatchObject({ data: { id: (first.body.data as { id: string }).id, replayed: true } });
  expect((await apply(reply, { kind: "contact", email: email.toUpperCase(), direction: "inbound", progress: {topics:["funding_unavailable"], next_step:"check_funding"} }, before.revision + 1)).body)
    .toMatchObject({ data: { effect: "contact", outcome: "recorded", after: "inbound", revision: before.revision + 2 } });
  const inbound = { kind: "contact", email, direction: "inbound" };
  expect((await apply(automatic, { kind: "status", status: "interview" }, before.revision + 2)).httpStatus).toBe(404);
  expect((await apply(automatic, inbound, before.revision + 2)).httpStatus).toBe(404);
  expect((await apply(automatic, { ...inbound, automatic_reply: true }, before.revision + 2)).body)
    .toMatchObject({ data: { effect: "contact", outcome: "recorded", after: "inbound", revision: before.revision + 3 } });
  expect(await tool("source.gmail.application_updates.flag", { message_id: unmatched.id, reason: "no_matching_application" }))
    .toMatchObject({ ok: true, status: "review" });
  const events = (await db.pool.query(`SELECT c.id AS contact_id,c.email,c.role,c.project_shared,l.application_id,e.channel,e.direction,e.summary,e.response
    FROM plugin_phd_application.application_contact_events e
    JOIN plugin_phd_application.application_contacts c ON c.id=e.contact_id
    JOIN plugin_phd_application.application_contact_links l ON l.contact_id=c.id
    WHERE l.application_id=$1 ORDER BY e.created_at`, [appId])).rows;
  const sharedContact = events[0]?.contact_id;
  expect(sharedContact).toBeTruthy();
  expect(sharedContact).not.toBe(contactId);
  const original = await db.pool.query("SELECT project_shared,name FROM plugin_phd_application.application_contacts WHERE id=$1", [contactId]);
  expect(original.rows).toEqual([{ project_shared: false, name: "Existing supervisor" }]);
  expect(events).toEqual([
    { contact_id: sharedContact, email, role: "supervisor", project_shared: true, application_id: appId, channel: "email", direction: "outbound", summary: "Email sent", response: "awaiting" },
    { contact_id: sharedContact, email, role: "supervisor", project_shared: true, application_id: appId, channel: "email", direction: "inbound", summary: "Email received · funding unavailable", response: "replied" },
    { contact_id: sharedContact, email, role: "supervisor", project_shared: true, application_id: appId, channel: "email", direction: "inbound", summary: "Automatic email reply received", response: "none" },
  ]);
  expect(await appRow(appId)).toMatchObject({ status: before.status, status_changed_at: before.status_changed_at });
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [runId]);
  const report = await settleGmailDigestRun(db.pool, config, await loadRun(), "Correspondence recorded for ETH Zurich.", (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, runId, { content }));
  expect(report).toMatchObject({ session_id: digest.session_id });
  expect(await items(digest.id)).toMatchObject([
    { google_message_id: sent.id, status: "done", attempts: 0 },
    { google_message_id: reply.id, status: "done", attempts: 0 },
    { google_message_id: automatic.id, status: "done", attempts: 0 },
    { google_message_id: unmatched.id, status: "review", reason: "no_matching_application" },
  ]);
  const list = (query = "") => app.inject({ method: "GET", url: `/api/v1/sources/gmail/digests${query}` });
  const reviewQuery = `?application_review_project_id=${project}`;
  const ownerList = await list(reviewQuery);
  expect(ownerList.statusCode, ownerList.body).toBe(200);
  expect(GmailDigestListSchema.parse(ownerList.json()).digests[0]?.review_items).toEqual([{
    message_id: unmatched.id, received_at: iso(unmatched.at), reason: "no_matching_application",
    gmail_url: expect.stringMatching(new RegExp(`#all/${unmatched.id}$`)),
  }]);
  const compact = GmailDigestListSchema.parse((await list()).json()).digests[0];
  expect(compact?.review_available).toBe(true);
  expect(compact?.review_items).toBeUndefined();
  await db.pool.query(`UPDATE gmail_digest_mail_items SET status='failed',reason='read_failed' WHERE digest_id=$1 AND google_message_id=$2`, [digest.id, unmatched.id]);
  expect(GmailDigestListSchema.parse((await list(reviewQuery)).json()).digests[0])
    .toMatchObject({mail_items: {review: 0, failed: 1}});
  expect(GmailDigestListSchema.parse((await list()).json()).digests[0]?.review_available).toBeUndefined();
  await db.pool.query(`UPDATE gmail_digest_mail_items SET status='review',reason='no_matching_application' WHERE digest_id=$1 AND google_message_id=$2`, [digest.id, unmatched.id]);
  await db.pool.query(`UPDATE gmail_digests SET status='ended',ended_at=now() WHERE id=$1`, [digest.id]);
  const ended = GmailDigestListSchema.parse((await list(reviewQuery)).json()).digests[0];
  expect(ended?.mail_items?.review).toBe(1);
  expect(ended?.review_available).toBeUndefined();
  expect(ended?.review_items).toBeUndefined();
  for (const user of [peer, admin]) {
    as(user);
    expect(GmailDigestListSchema.parse((await list(reviewQuery)).json()).digests).toEqual([]);
  }
});

it.each([true,false])("adds sent mail only on explicit confirmation (combined=%s)",async combined=>{
  const {run,digest}=await confirmedAutomation(["interview"]);
  await db.pool.query("UPDATE gmail_digests SET runtime_binding=runtime_binding-'sent_from' WHERE id=$1",[digest.id]);
  const draft=combined ? await proposeGmailSetup(db.pool,config,run,space,{application_updates:{add_sent:true}},randomUUID())
    : await proposeGmailApplicationUpdates(db.pool,config,run,space,{add_sent:true},randomUUID());
  const id=String(draft.modelResult.proposal_id);
  const card=(await db.pool.query("SELECT payload_json FROM proposals WHERE id=$1",[id])).rows[0].payload_json;
  expect(combined ? card.parts[0] : card).toMatchObject({effects:["interview"],include_sent:true});
  expect((await accept(id)).statusCode).toBe(200);
  expect((await db.pool.query("SELECT runtime_binding FROM gmail_digests WHERE id=$1",[digest.id])).rows[0].runtime_binding.sent_from).toBeTruthy();
});

it("settles frozen mail that turned spam, trash, sent or draft before it was read as examined and not eligible, never as citable released mail", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  // A card accepted before sent-mail support still grants inbox-only access.
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding-'sent_from' WHERE id=$1`, [digest.id]);
  expect((await proposeGmailSetup(db.pool,config,run,space,{application_updates:{}},randomUUID())).modelResult)
    .toMatchObject({already_allowed:["application_updates"]});
  expect((await proposeGmailApplicationUpdates(db.pool,config,run,space,{},randomUUID())).modelResult)
    .toMatchObject({already_allowed:true});
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const mails = await newMail(connectionId, digest.id, 5);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  // After the delivery froze them, the owner moved four of them: to spam, to trash, one is their own sent copy,
  // one became a draft. Only the fifth is still eligible.
  const [spam, trash, sent, draft, kept] = mails as [Mail, Mail, Mail, Mail, Mail];
  spam.labels = ["SPAM", "UNREAD"]; trash.labels = ["TRASH"]; sent.labels = ["INBOX", "SENT"]; draft.labels = ["DRAFT"];
  const ineligible = [spam, trash, sent, draft].map((mail) => mail.id);
  const { call, tool, loadRun } = await launch(run, runId, hostId);
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect((read.body as any).data.items.map((item: { id: string }) => item.id)).toEqual([kept.id]);
  // The release credential names only the eligible message.
  const released = (await db.pool.query(`SELECT resource_ids_json FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows.map((row) => row.resource_ids_json);
  expect(released).toEqual([[kept.id]]);
  const byId = async () => new Map((await items(digest.id)).map((item: { google_message_id: string }) => [item.google_message_id, item]));
  for (const id of ineligible) expect((await byId()).get(id)).toMatchObject({ status: "done", reason: "not_eligible", attempts: 0 });
  expect((await byId()).get(kept.id)).toMatchObject({ status: "pending" });
  // None of them can be cited: no fact, no flag.
  const before = await appRow(eth);
  for (const mail of [spam, sent]) {
    const fact = await call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: before.revision,
      source: { kind: "gmail", message_id: mail.id, received_at: iso(mail.at) }, effect: { kind: "status", status: "interview" } });
    expect(fact.httpStatus).toBe(404);
    expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail.id, reason: "unclear_fact" }))).toContain("gmail_digest_message_unknown");
  }
  expect(await appRow(eth)).toEqual(before);
  // No decision for the eligible message. Only it must come back on the next delivery.
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [runId]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), "Nothing recorded.", async () => ({ id: "reply" }))).toEqual({ id: "reply" });
  const settled = await byId();
  expect(settled.get(kept.id)).toMatchObject({ status: "pending", attempts: 1 });
  for (const id of ineligible) expect(settled.get(id)).toMatchObject({ status: "done", reason: "not_eligible", attempts: 0 });
  expect([...settled.values()].filter((item: any) => item.status === "pending")).toHaveLength(1);
  // The owner's list shows them as settled, without the internal reason.
  const listed = await listGmailApplicationUpdates(db.pool, config, run, space);
  const recent = (listed.modelResult as any).automations[0].recent as { message_id: string; status: string; reason: string | null }[];
  for (const id of ineligible) expect(recent.find((item) => item.message_id === id)).toMatchObject({ status: "done", reason: null });
});

it("gives up a frozen message Gmail answers with 404 at its read, uncitable, while the other mail of the batch is read, recorded and settled", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [gone, kept] = await newMail(connectionId, digest.id, 2) as [Mail, Mail];
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  // After the delivery froze both, the owner deleted one for good: Gmail answers its get with 404.
  google.messages.delete(gone.id);
  const { call, tool, loadRun } = await launch(run, runId, hostId);
  const read = await call("source.gmail.digest.read", {});
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect((read.body as any).data.items.map((item: { id: string }) => item.id)).toEqual([kept.id]);
  // Released, and so citable, is only the message that was read.
  expect((await db.pool.query(`SELECT resource_ids_json FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows.map((row) => row.resource_ids_json)).toEqual([[kept.id]]);
  const byId = async () => new Map((await items(digest.id)).map((item: { google_message_id: string }) => [item.google_message_id, item]));
  expect((await byId()).get(gone.id)).toMatchObject({ status: "failed", reason: "read_failed", attempts: 0 });
  expect((await byId()).get(kept.id)).toMatchObject({ status: "pending" });
  const fact = (mail: Mail, revision: number) => call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: revision,
    source: { kind: "gmail", message_id: mail.id, received_at: iso(mail.at) }, effect: { kind: "status", status: "interview" } });
  const before = await appRow(eth);
  expect((await fact(gone, before.revision)).httpStatus).toBe(404);
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: gone.id, reason: "unclear_fact" }))).toContain("gmail_digest_message_unknown");
  expect(await appRow(eth)).toEqual(before);
  // The other message of the same batch goes on as usual.
  const recorded = await fact(kept, before.revision);
  expect(recorded.httpStatus, JSON.stringify(recorded.body)).toBe(200);
  expect((recorded.body as { data: Record<string, unknown> }).data).toMatchObject({ outcome: "recorded", after: "interview" });
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [runId]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), "Interview recorded.", async () => ({ id: "reply" }))).toEqual({ id: "reply" });
  const settled = await byId();
  expect(settled.get(kept.id)).toMatchObject({ status: "done", reason: null });
  expect(settled.get(gone.id)).toMatchObject({ status: "failed", reason: "read_failed", attempts: 0 });
  // Nothing waits on it any more, and the automation neither failed nor paused.
  expect((await db.pool.query(`SELECT status,failure_count,last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ status: "active", failure_count: 0, last_error_code: null });
  expect([...settled.values()].filter((item: any) => item.status === "pending")).toEqual([]);
});

it("keeps a frozen message Gmail answers with a 5xx waiting and the page failing, so the same Run's read retries it", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const [flaky, kept] = await newMail(connectionId, digest.id, 2) as [Mail, Mail];
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  google.failing.set(flaky.id, 500);
  const { call } = await launch(run, runId, hostId);
  const failed = await call("source.gmail.digest.read", {});
  expect(failed.httpStatus, JSON.stringify(failed.body)).toBe(503);
  // Nothing was released or settled: both still wait, with no attempt counted on mail the model never had.
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM agent_data_read_logs WHERE run_id=$1`, [runId])).rows[0].n).toBe(0);
  for (const item of await items(digest.id)) expect(item).toMatchObject({ status: "pending", reason: null, attempts: 0 });
  // Gmail recovers: the retry reads both.
  google.failing.delete(flaky.id);
  const retried = await call("source.gmail.digest.read", {});
  expect(retried.httpStatus, JSON.stringify(retried.body)).toBe(200);
  expect((retried.body as any).data.items.map((item: { id: string }) => item.id).sort()).toEqual([flaky.id, kept.id].sort());
});

it("counts a failure only against mail released to the Run: none for a launch that read nothing", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const proven = await runningDelivery(digest.id);
  // The launch started, then failed (a read timed out, the runtime crashed) before any mail was released.
  const { loadRun } = await launch(run, proven.run_id, hostId);
  await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [proven.run_id]);
  expect(await settleGmailDigestRun(db.pool, config, await loadRun(), null, async () => null)).toBeNull();
  expect((await db.pool.query(`SELECT error_code FROM gmail_digest_deliveries WHERE id=$1`, [proven.id])).rows[0].error_code).toBe("gmail_digest_run_failed");
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending", attempts: 0 });
});

it("takes the Project first for an application read's release too: mail_fact.apply and application.get of one Run never deadlock", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  // Interleave deterministically: another transaction holds the Project, the fact queues for it first, then the
  // application read's release. Taking people and the Run before the Project, that release would hold the Run
  // FOR UPDATE while waiting for the Project the fact then holds FOR UPDATE while waiting for the Run.
  const blocker = await db.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [project]);
    const fact = call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: 1,
      source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect: { kind: "status", status: "interview" } });
    await until(async () => await lockWaiters() >= 1, "the fact to wait for the Project");
    const get = call("plugin.phd_application.application.get", { project_id: project, application_id: eth });
    await until(async () => await lockWaiters() >= 2, "the read's release to wait");
    await blocker.query("COMMIT");
    const [recorded, read] = await Promise.all([fact, get]);
    expect([recorded.httpStatus, read.httpStatus], JSON.stringify([recorded.body, read.body])).toEqual([200, 200]);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
  }
  expect(await appRow(eth)).toMatchObject({ status: "interview" });
});

it("takes the Project first for an ordinary application.update too: it races the owner's on-demand Gmail read release in one Run without a deadlock", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: source, session } = await ownerConversation();
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const generation = (await db.pool.query(`SELECT generation FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0].generation;
  const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
  await new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
    { consentId: "core:gmail", projectId: project, connectionId, generation, purpose: "on_demand_read" });
  deliver({ subject: "Interview invitation" });
  // An ordinary turn of the owner's private conversation with both tools, as the conversation grants them, launched isolated.
  const tools = ["source.gmail.mail.read", "plugin.phd_application.application.update"];
  const turnId = await ownerTurn(source, session, tools);
  const { buildRunToolGrants } = await import("../src/modules/systemActions/runToolGrants.js");
  const { pluginToolPins } = await import("../src/modules/plugins/dataAccess.js");
  const snapshot = await buildRunToolGrants(tools, { allowed_tools: tools }, { db: db.pool, spaceId: space, userId: owner, config,
    scenario: { origin: "manual", instructingUserId: owner, audience: [owner] }, sessionId: session });
  await db.pool.query(`UPDATE runs SET permission_snapshot_json=$2::jsonb WHERE id=$1`, [turnId, JSON.stringify({ tool_grants: snapshot, plugin_tool_pins: pluginToolPins(config, snapshot) })]);
  const launchId = randomUUID(), hostId = (await db.pool.query(`SELECT execution_host_id FROM agent_runtime_profiles p JOIN runs r ON r.agent_id=p.agent_id WHERE r.id=$1 AND p.is_default`, [turnId])).rows[0].execution_host_id;
  await db.pool.query(`UPDATE run_attempts SET launch_id=$2,launch_isolation_json=$3::jsonb WHERE run_id=$1`, [turnId, launchId,
    JSON.stringify({ launch_id: launchId, host_id: hostId, host_kind: "server", egress_profile: "none", sandbox_mode: "read_write" })]);
  const turn = await loadRunRow(turnId);
  // Interleave deterministically: a reader holds the Run FOR SHARE, so the mail read's release (Project FOR SHARE →
  // person → Run FOR UPDATE) waits for the Run while holding the Project; then the update starts. Pinning person and
  // Run before its Project, the update would hold the Run FOR SHARE and wait for that Project: a deadlock.
  const blocker = await db.pool.connect();
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM runs WHERE id=$1 FOR SHARE", [turn.id]);
    const read = toolCall(turn, "source.gmail.mail.read", { query: "interview", max_messages: 1 }) as Promise<OperationToolResponse>;
    await until(async () => await lockWaiters() >= 1, "the mail read's release to wait for the Run");
    const update = toolCall(turn, "plugin.phd_application.application.update", { project_id: project, application_id: eth, revision: 1, notes: "Ask about funding" }) as Promise<OperationToolResponse>;
    await until(async () => await lockWaiters() >= 2, "the update to wait");
    await blocker.query("COMMIT");
    const [mail, updated] = await Promise.all([read, update]);
    expect(mail.httpStatus, JSON.stringify(mail.body)).toBe(200);
    // A write into this Project after the owner's own mail of it is allowed: both succeed, neither deadlocks.
    expect(updated.httpStatus, JSON.stringify(updated.body)).toBe(200);
  } finally {
    await blocker.query("ROLLBACK").catch(() => undefined);
    blocker.release();
  }
  expect((await db.pool.query(`SELECT notes,revision FROM plugin_phd_application.applications WHERE id=$1`, [eth])).rows[0]).toMatchObject({ notes: "Ask about funding", revision: 2 });
});

it("refuses a flag once the runtime reported a fallback to another model", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, tool, fallBack } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  await fallBack();
  expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail!.id, reason: "unclear_fact" }))).toContain("gmail_digest_unavailable");
  expect((await items(digest.id))[0]).toMatchObject({ status: "pending" });
});

it("refuses a flag once the Run's audience widened or the owner's consent ended", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  const [first, second] = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const { run_id: runId } = await runningDelivery(digest.id);
  const { call, tool } = await launch(run, runId, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const flag = async (mail: Mail) => JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail.id, reason: "unclear_fact" }));
  await db.pool.query(`UPDATE runs SET visibility='space_shared' WHERE id=$1`, [runId]);
  expect(await flag(first!)).toContain("gmail_digest_unavailable");
  await db.pool.query(`UPDATE runs SET visibility='private' WHERE id=$1`, [runId]);
  expect(await flag(first!)).toContain('"status":"review"');
  await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  expect(await flag(second!)).toContain("gmail_digest_unavailable");
  expect((await items(digest.id)).map((row) => row.status)).toEqual(["review", "pending"]);
});

async function grantRunReaders(run: string, members: string[]) {
  for (const user of members.filter((id) => id !== owner)) await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
    VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), space, run, user, owner]);
}

/** Binds `session`'s Agents exactly as `from` binds them, so a Run of that Agent participates there. */
async function bindBackendsAs(from: string, session: string) {
  await db.pool.query(`INSERT INTO session_conversation_backends (id,space_id,session_id,bound_by_user_id,agent_id,runtime_profile_id,runtime_key_snapshot,backend_mode_snapshot,
      model_name_snapshot,model_provider_id_snapshot,runtime_config_snapshot_json,runtime_policy_snapshot_json,session_config_json,participating,created_at,updated_at)
    SELECT gen_random_uuid()::text,space_id,$2,bound_by_user_id,agent_id,runtime_profile_id,runtime_key_snapshot,backend_mode_snapshot,model_name_snapshot,model_provider_id_snapshot,
      runtime_config_snapshot_json,runtime_policy_snapshot_json,session_config_json,true,now(),now() FROM session_conversation_backends WHERE session_id=$1`, [from, session]);
}

/** The owner's Room of the Project with `members`, its Agent bound as in the owner's private conversation, and a turn of the owner there. */
async function ownerRoomTurn(privateRun: string, privateSession: string, members: string[], mainline = false) {
  const conversation = mainline
    ? { room: (await db.pool.query(`SELECT id FROM rooms WHERE project_id=$1 AND is_mainline`, [project])).rows[0].id as string, session: randomUUID() }
    : await roomConversation(members);
  if (mainline) await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [conversation.session, space, conversation.room, project]);
  await bindBackendsAs(privateSession, conversation.session);
  const run = randomUUID();
  const source = (await db.pool.query(`SELECT agent_id,agent_version_id,runtime_profile_id,runtime_key,runtime_profile_snapshot_json FROM runs WHERE id=$1`, [privateRun])).rows[0];
  await seedRun(db.pool, { id: run, space, owner, agent: source.agent_id, version: source.agent_version_id, existingAgent: true });
  // A Room turn is read by the Room's members: `selected_users` with a grant for each of them, as Room Runs are.
  await db.pool.query(`UPDATE runs SET visibility='selected_users',trigger_origin='manual',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,runtime_key=$5 WHERE id=$1`,
    [run, owner, project, conversation.session, source.runtime_key]);
  await grantRunReaders(run, members);
  return { ...conversation, run };
}

it("ADR 0035 §1: enabled from a Room on one card naming its readers, runs privately and posts only structured results on applications the Project reads", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession, hostId } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, { effects: ["interview", "rejected", "contact"] }, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
  expect(String(drafted.modelResult.next_step)).toContain("Only the mailbox owner sees and decides the card");
  const card = (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  // Owner-only card: mailbox, fixed Agent and model, the facts it may record, and who reads the results — now and later.
  expect(card).toMatchObject({ proposal_type: "gmail_digest_create", visibility: "private", owner_user_id: owner });
  expect(card.payload_json).toMatchObject({ kind: "application", shared_conversation: true, effects: ["interview", "rejected", "contact"],
    runtime_binding: { pinned_model: "synthetic-model-a" }, audience: { kind: "room", reader_user_ids: [owner, peer].sort() } });
  expect(card.summary).toContain("owner@gmail.example");
  expect(card.summary).toContain("synthetic-model-a");
  expect(card.summary).toContain("interview invitations, rejections");
  expect(card.summary).toContain("Mail text, the Agent's report and unclear messages stay with you");
  expect(card.summary).toContain("everyone who joins this Room later");

  // A reader added after drafting was never shown on the card: it cannot be accepted until a new card names them.
  const late = randomUUID();
  await seedSpaceMember(db.pool, { space, user: late });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, late]);
  const lateRow = randomUUID();
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [lateRow, space, room.room, late]);
  as(peer);
  expect((await accept(card.id)).statusCode).toBe(404);
  as(owner);
  const refused = await accept(card.id);
  expect(refused.statusCode, refused.body).toBe(409);
  expect(refused.body).toContain("gmail_digest_audience_changed");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests`)).rows[0].n).toBe(0);
  await db.pool.query(`DELETE FROM room_user_members WHERE id=$1`, [lateRow]);
  const res = await accept(card.id);
  expect(res.statusCode, res.body).toBe(200);

  // The automation runs in the owner's own private execution conversation; the Room only receives notices.
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [card.id])).rows[0];
  expect(digest).toMatchObject({ kind: "application", status: "active", notice_session_id: room.session });
  expect(digest.session_id).not.toBe(room.session);
  const execution = (await db.pool.query(`SELECT user_id,room_id,project_id,metadata_json FROM sessions WHERE id=$1`, [digest.session_id])).rows[0];
  expect(execution).toMatchObject({ user_id: owner, room_id: null, project_id: project, metadata_json: { gmail_application_execution: true } });
  expect((await db.pool.query(`SELECT bound_by_user_id,session_config_json FROM session_conversation_backends WHERE session_id=$1`, [digest.session_id])).rows[0])
    .toMatchObject({ bound_by_user_id: owner, session_config_json: [{ id: "model", value: "synthetic-model-a" }] });

  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const oxford = await application("University of Oxford", "DPhil in Engineering");
  // New records are shared with the Project; an older record only its owner reads stays private.
  await db.pool.query(`UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1`, [oxford]);
  const recipient = "private-supervisor@uni.example";
  const sent = deliver({ at: Date.parse(digest.runtime_binding.sent_from), labels: ["SENT"], to: recipient, from: "owner@gmail.example" });
  const [invite, rejection] = await newMail(connectionId, digest.id, 2);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = (await db.pool.query(`SELECT dl.id,r.id AS run_id,r.session_id,r.visibility FROM gmail_digest_deliveries dl JOIN runs r ON r.id=dl.run_id WHERE dl.digest_id=$1`, [digest.id])).rows[0];
  expect(delivery).toMatchObject({ session_id: digest.session_id, visibility: "private" });
  const { loadRun, call } = await launch(privateRun, delivery.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (applicationId: string, message: Mail, status: string) => call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: applicationId, expected_revision: (await appRow(applicationId)).revision,
    source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status } });
  expect((await apply(eth, invite!, "interview")).httpStatus).toBe(200);
  expect((await apply(oxford, rejection!, "rejected")).httpStatus).toBe(200);
  const correspondence = await call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
    source: { kind: "gmail", message_id: sent.id, received_at: iso(sent.at) }, effect: { kind: "contact", direction: "outbound", email: recipient, progress: "correspondence_only" },
  });
  expect(correspondence.httpStatus, JSON.stringify(correspondence.body)).toBe(200);
  // A replay keeps nothing new in either the existing notice or the application journal.
  expect((await apply(eth, invite!, "interview")).httpStatus).toBe(200);
  expect((await db.pool.query(`SELECT id FROM plugin_phd_application.application_history
    WHERE project_id=$1 AND operation='mail_fact.apply'`, [project])).rows).toEqual([]);
  const kept = (await db.pool.query(`SELECT application_id,effect,before_value,after_value,application_label FROM gmail_application_shared_results WHERE digest_id=$1 ORDER BY recorded_at,id`, [digest.id])).rows;
  expect(kept).toEqual([
    { application_id: eth, effect: "interview", before_value: "planning", after_value: "interview", application_label: "ETH Zurich · PhD in Computer Science" },
    { application_id: eth, effect: "contact", before_value: null, after_value: "outbound", application_label: "ETH Zurich · PhD in Computer Science" },
  ]);
  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [delivery.run_id]);
  await settleGmailDigestRun(db.pool, config, await loadRun(), `${SUBJECT_MARK} recorded an interview; ${BODY_MARK}`, (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, delivery.run_id, { content }));
  // The Room's one notice: the shared application's change only — never mail text, the model's report or the private application.
  const notices = (await db.pool.query(`SELECT role,content,metadata_json FROM messages WHERE session_id=$1`, [room.session])).rows;
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ role: "system", metadata_json: { room_display: "system_notice", execution_event: "gmail_application_updates" } });
  expect(notices[0].content).toContain("ETH Zurich · PhD in Computer Science: status interview (was planning)");
  expect(notices[0].content).toContain("ETH Zurich · PhD in Computer Science: email sent");
  for (const hidden of ["Oxford", SUBJECT_MARK, BODY_MARK, "owner@gmail.example", recipient]) expect(notices[0].content).not.toContain(hidden);
  expect((await db.pool.query(`SELECT content FROM messages WHERE session_id=$1 AND role='assistant'`, [digest.session_id])).rows[0].content).toContain(SUBJECT_MARK);

  // Managed from the Room: content-free status (no mailbox, no per-message outcomes) and pausing; resuming is a new card.
  const turn = await ownerTurn(privateRun, room.session, ["source.gmail.application_updates.list", "source.gmail.application_updates.set_status"], "selected_users");
  await grantRunReaders(turn, [owner, peer]);
  const listing = await listGmailApplicationUpdates(db.pool, config, turn, space);
  expect(listing.modelResult).toMatchObject({ ok: true, automations: [expect.objectContaining({ digest_id: digest.id, results_to: "shared" })] });
  expect(JSON.stringify(listing.modelResult)).not.toMatch(/owner@gmail\.example|recent|mail_items/);
  expect((await db.pool.query(`SELECT context_taint_json FROM runs WHERE id=$1`, [turn])).rows[0].context_taint_json?.plugin_reads ?? []).toEqual([]);
  expect((await setGmailApplicationUpdatesStatus(db.pool, turn, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true, status: "paused" });
});

it("ADR 0035 §2: one card in a Room confirms reading, a rule digest and application updates together, each kept, paused and ended on its own; what is allowed is reused", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const proposals = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='gmail_setup'`)).rows[0].n as number;
  const drafted = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, rule_digest: true, application_updates: { effects: ["interview"] } }, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true, reused: [] });
  const card = (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(card).toMatchObject({ proposal_type: "gmail_setup", visibility: "private", owner_user_id: owner });
  expect(card.payload_json).toMatchObject({ on_demand_read: true, shared_conversation: true, audience: { kind: "room" },
    parts: [expect.objectContaining({ kind: "rule", runtime_binding: expect.any(Object) }), expect.objectContaining({ kind: "application", effects: ["interview"] })] });
  for (const text of ["read and search owner@gmail.example", "5 messages per page by default and up to 500", "monitors match", "interview invitations", "Runs on ", "everyone who joins this Room later", "kept, paused and ended on its own"])
    expect(card.summary).toContain(text);
  as(peer);
  expect((await accept(card.id)).statusCode).toBe(404);
  as(owner);
  const res = await accept(card.id);
  expect(res.statusCode, res.body).toBe(200);
  // Three separate records, each with its own consent.
  const grants = (await db.pool.query(`SELECT plugin_id,purpose FROM plugin_data_grants WHERE status='active' ORDER BY purpose`)).rows;
  expect(grants).toEqual([{ plugin_id: "core:gmail_digest", purpose: "application_update" }, { plugin_id: "core:gmail", purpose: "on_demand_read" },
    // Others work in this Project: the same card lets it keep what is organised from the mail, and says so.
    { plugin_id: "core:gmail", purpose: "project_results" }, { plugin_id: "core:gmail_digest", purpose: "rule_digest" }]);
  expect(card.payload_json.project_results).toBe(true);
  const digests = (await db.pool.query(`SELECT id,kind,status,session_id,notice_session_id FROM gmail_digests WHERE proposal_id=$1 ORDER BY kind`, [card.id])).rows;
  expect(digests.map((row) => [row.kind, row.status])).toEqual([["application", "active"], ["rule", "active"]]);
  expect(digests.find((row) => row.kind === "rule").session_id).toBe(room.session);
  expect(digests.find((row) => row.kind === "application").notice_session_id).toBe(room.session);

  // The same request again needs no card: everything is reused.
  const again = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, rule_digest: true, application_updates: { effects: ["interview"] } }, randomUUID());
  expect(again.modelResult).toMatchObject({ ok: true, already_allowed: ["read", "rule_digest", "application_updates"] });
  expect(await proposals()).toBe(1);
  // Something new is the only thing on the next card.
  const wider = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, daily_digest: { local_time: "08:00", time_zone: "Europe/Berlin" } }, randomUUID());
  expect(wider.modelResult).toMatchObject({ ok: true, reused: ["read"] });
  expect((await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [wider.modelResult.proposal_id])).rows[0].payload_json)
    .toMatchObject({ on_demand_read: false, parts: [expect.objectContaining({ kind: "daily", local_time: "08:00" })] });
  // Pausing one part leaves the others as they are.
  const application = digests.find((row) => row.kind === "application").id;
  const turn = await ownerTurn(privateRun, room.session, ["source.gmail.application_updates.set_status"], "selected_users");
  await grantRunReaders(turn, [owner, peer]);
  expect((await setGmailApplicationUpdatesStatus(db.pool, turn, space, { digest_id: application, status: "paused" }, config)).modelResult).toMatchObject({ ok: true });
  expect((await db.pool.query(`SELECT kind,status FROM gmail_digests WHERE proposal_id=$1 ORDER BY kind`, [card.id])).rows).toEqual([{ kind: "application", status: "paused" }, { kind: "rule", status: "active" }]);
  expect((await db.pool.query(`SELECT purpose FROM plugin_data_grants WHERE status='active' AND plugin_id='core:gmail' ORDER BY purpose`)).rows.map((row) => row.purpose)).toEqual(["on_demand_read", "project_results"]);
  void connectionId;
});

/** A running `manual` turn of `user` in `sessionId`, with the snapshot the server builds for it (offering included). */
async function memberTurn(agentRun: string, user: string, sessionId: string, tools: string[]) {
  const id = randomUUID();
  const source = (await db.pool.query(`SELECT agent_id,agent_version_id FROM runs WHERE id=$1`, [agentRun])).rows[0];
  await seedRun(db.pool, { id, space, owner: user, agent: source.agent_id, version: source.agent_version_id, existingAgent: true });
  return await startTurn(id, user, sessionId, tools);
}

/** Starts a Run as `user`'s own `manual` turn in `sessionId` offering `tools`; its recorded taint is left as it is. */
async function startTurn(id: string, user: string, sessionId: string, tools: string[]) {
  const { buildRunToolGrants } = await import("../src/modules/systemActions/runToolGrants.js");
  const { pluginToolPins } = await import("../src/modules/plugins/dataAccess.js");
  const snapshot = await buildRunToolGrants(tools, { allowed_tools: tools }, { db: db.pool, spaceId: space, userId: user, config,
    scenario: { origin: "manual", instructingUserId: user, audience: [user] }, sessionId });
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4,permission_snapshot_json=$5::jsonb WHERE id=$1`,
    [id, user, project, sessionId, JSON.stringify({ tool_grants: snapshot, plugin_tool_pins: pluginToolPins(config, snapshot) })]);
  await db.pool.query(`INSERT INTO run_attempts(id,space_id,run_id,attempt_number,status,created_at,updated_at) VALUES ($1,$2,$3,1,'running',now(),now())
    ON CONFLICT (space_id,run_id,attempt_number) DO UPDATE SET status='running',updated_at=now()`, [randomUUID(), space, id]);
  return { id, offered: snapshot.map((grant) => grant.action_id) };
}

it("adds an invitee at once; a Project-wide Gmail grant reaches only the audience its owner named", async () => {
  await connect();
  const {run} = await ownerConversation();
  const tool = "source.gmail.delegated.read";
  const consent = await proposeGmailDelegation(db.pool, run, space, {project_wide: true}, randomUUID());
  as(owner);
  expect((await accept(String(consent.modelResult.proposal_id))).statusCode).toBe(200);
  const audience = async () => (await db.pool.query(`SELECT member_user_ids FROM gmail_read_delegations WHERE status='active' AND grantee_user_id IS NULL`)).rows[0]?.member_user_ids;
  expect(await audience()).toEqual(expect.arrayContaining([peer]));
  expect(await audience()).not.toContain(owner);
  const repository = new PgProjectRepository(db.pool);
  const join = async () => {
    const invitee = randomUUID();
    await seedSpaceMember(db.pool, {space, user: invitee});
    // Joining waits for nobody: no mailbox owner card, the invitee is a member at once.
    expect(await repository.addMember({spaceId: space, userId: admin}, project, {user_id: invitee, role: "member"})).not.toHaveProperty("pending_mailbox_approval");
    expect(await repository.listMembers({spaceId: space, userId: owner}, project)).toContainEqual(expect.objectContaining({user_id: invitee, role: "member"}));
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, invitee, project]);
    return {invitee, session};
  };
  const first = await join();
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE proposal_type='project_member_mailbox_approval'`)).rows[0].n).toBe(0);
  // Granted before they joined: it does not reach them (no earlier authorization is widened by joining).
  expect((await memberTurn(run, first.invitee, first.session, [tool])).offered).not.toContain(tool);
  // A member who read the Project when it was granted does.
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  expect((await memberTurn(run, peer, peerSession, [tool])).offered).toContain(tool);
  // The owner explicitly includes current and future members: the earlier invitee and anyone joining later read it.
  const future = await proposeGmailDelegation(db.pool, run, space, {project_wide: true, include_future_members: true}, randomUUID());
  expect(future.modelResult).toMatchObject({ok: true, proposal_id: expect.any(String)});
  as(owner);
  expect((await accept(String(future.modelResult.proposal_id))).statusCode).toBe(200);
  expect(await audience()).toBeNull();
  expect((await memberTurn(run, first.invitee, first.session, [tool])).offered).toContain(tool);
  const later = await join();
  expect((await memberTurn(run, later.invitee, later.session, [tool])).offered).toContain(tool);
});

it.each(["Connector", "owner card"] as const)("shares Gmail read access once with the entire Project through %s", async entry => {
  const connectionId = await connect();
  const { run: ownerRun, agent } = await ownerConversation();
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: owner });
  const tool = "source.gmail.delegated.read";
  const logEvent = "plugin.phd_application.contact.log_event";
  const createItem = "plugin.phd_application.item.create";
  await ok(action("official_plugin.project_binding.bind", {plugin_id: "phd_application", project_id: project}));
  const {application_id} = await ok(action("plugin.phd_application.application.create", {project_id: project, institution: "Example University", program: "PhD"}));
  const {contact_id} = await ok(action("plugin.phd_application.contact.create", {project_id: project, name: "Project supervisor", role: "supervisor"}));
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);

  const connector = "/api/v1/me/connectors/gmail";
  const personal = (await app.inject(connector)).json();
  expect(personal).toMatchObject({ owner_user_id: owner, mailboxes: [{ connection: { id: connectionId } }] });
  const connected_at = personal.mailboxes[0].connection.connected_at;
  const foreign = `${connector}/${connectionId}`;
  const change = (allow: string[], revoke: string[], members: { allow_member_reads?: string[]; revoke_member_reads?: string[] } = {}) => app.inject({
    method: "PUT", url: foreign + "/projects", payload: { connected_at, share_project_results: true, allow, revoke, ...members },
  });
  if (entry === "Connector") {
    const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
    const { generation } = (await db.pool.query<{ generation: number }>("SELECT generation FROM gmail_connections WHERE id=$1", [connectionId])).rows[0]!;
    await new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
      { projectId: project, connectionId, generation, consentId: "core:gmail", purpose: "on_demand_read" });
    expect((await app.inject(connector)).json().mailboxes[0]).toMatchObject({ project_ids: [], owner_only_project_ids: [project] });
    expect((await app.inject({
      method: "PUT", url: foreign + "/projects", payload: { connected_at, allow: [project], revoke: [] },
    })).statusCode).toBe(422);
    expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);
    // An earlier consent to read alone is not the authorization; it is shown for what it is until the owner gives one.
    expect((await change([project], [])).statusCode).toBe(204);
    expect((await change([project], [])).statusCode).toBe(204);
    const mailbox = async () => (await app.inject(connector)).json().mailboxes[0];
    expect(await mailbox()).toMatchObject({ project_ids: [project], owner_only_project_ids: [], member_read_project_ids: [] });
    expect((await db.pool.query(`SELECT purpose,count(*)::int AS n FROM plugin_data_grants WHERE status='active' AND connection_id=$1 GROUP BY 1 ORDER BY 1`, [connectionId])).rows)
      .toEqual([{ purpose: "on_demand_read", n: 1 }, { purpose: "project_results", n: 1 }]);
    // It opens no mail to anybody: members search and read the original messages only by the owner's separate permission.
    expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);
    expect((await change([], [], { allow_member_reads: [project] })).statusCode).toBe(422);
    expect((await change([project], [], { allow_member_reads: [project], revoke_member_reads: [project] })).statusCode).toBe(422);
    expect((await change([project], [], { allow_member_reads: [project] })).statusCode).toBe(204);
    expect((await change([project], [])).statusCode).toBe(204);
    expect(await mailbox()).toMatchObject({ project_ids: [project], member_read_project_ids: [project] });
    // Withdrawing it leaves the authorization itself.
    expect((await change([], [], { revoke_member_reads: [project] })).statusCode).toBe(204);
    expect(await mailbox()).toMatchObject({ project_ids: [project], member_read_project_ids: [] });
    expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);
    expect((await change([project], [], { allow_member_reads: [project] })).statusCode).toBe(204);
  } else {
    const proposal = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
    expect(proposal.modelResult).toMatchObject({ ok: true });
    expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);
    as(peer);
    expect((await accept(String(proposal.modelResult.proposal_id))).statusCode).toBe(404);
    as(owner);
    expect((await accept(String(proposal.modelResult.proposal_id))).statusCode).toBe(200);
  }
  // The reading card gives members the mail and nothing else: what is organised from it needs the authorization itself.
  expect((await app.inject(connector)).json().mailboxes[0]).toMatchObject({ project_ids: entry === "Connector" ? [project] : [], member_read_project_ids: [project], owner_only_project_ids: [] });
  const grant = (await listGmailDelegations(db.pool, { spaceId: space, userId: owner })).find((row) => row.status === "active");
  expect(grant).toMatchObject({ grantee_user_id: null, query_scope: null });
  expect((await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID())).modelResult).toMatchObject({ already_allowed: true });

  as(peer);
  expect((await app.inject(connector)).json()).toMatchObject({
    owner_user_id: peer, mailboxes: [], projects: expect.arrayContaining([expect.objectContaining({ id: project })]),
  });
  expect((await change([], [project])).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: foreign + "/disconnect", payload: { connected_at } })).statusCode).toBe(404);
  expect((await app.inject({ method: "DELETE", url: foreign, payload: { connected_at } })).statusCode).toBe(404);
  expect((await app.inject({ method: "POST", url: connector + "/oauth/start", payload: { reconnect_connection_id: connectionId } })).statusCode).toBe(404);
  as(owner);

  deliver({ subject: `${SUBJECT_MARK} Interview`, body: BODY_MARK });
  const turn = await memberTurn(ownerRun, peer, peerSession, [tool, logEvent, createItem]);
  expect(turn.offered).toContain(tool);
  const before = google.calls.length;
  const read = await toolCall(await loadRunRow(turn.id), tool, { query: "(interview OR meeting)", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(JSON.stringify(read.body)).toContain(BODY_MARK);
  const list = google.calls.slice(before).map((call) => new URL(call.url)).find((url) => url.pathname.endsWith("/messages"));
  expect(list?.searchParams.get("q")).toBe("(interview OR meeting) -in:drafts -in:chats -in:spam -in:trash");

  // The mailbox owner is different from the editor, who saves a fact to the same Project
  // without clearing or replacing read provenance.
  const event = {project_id: project, contact_id, occurred_on: "2026-12-01", channel: "email",
    direction: "inbound", summary: "The supervisor proposed a new time.", response: "replied"};
  expect(turn.offered).toContain(logEvent);
  const write = await toolCall(await loadRunRow(turn.id), logEvent, event) as OperationToolResponse;
  expect(write.httpStatus, JSON.stringify(write.body)).toBe(200);
  expect((await loadRunRow(turn.id)).context_taint_json).toMatchObject({
    non_instructing_owner_user_ids: [owner],
  });
  const deadline = await toolCall(await loadRunRow(turn.id), createItem, {
    project_id: project, application_id, kind: "meeting", due_on: "2026-12-10", create_task: true,
  }) as OperationToolResponse;
  expect(deadline.httpStatus, JSON.stringify(deadline.body)).toBe(200);
  expect(deadline.body).toMatchObject({data: {task_id: null}});

  await db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, peer]);
  const viewerWrite = await toolCall(await loadRunRow(turn.id), logEvent, {...event, summary: "Read-only member"}) as OperationToolResponse;
  expect(viewerWrite.httpStatus).toBe(404);
  await db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [project, peer]);

  if (entry === "Connector") {
    expect((await change([], [project])).statusCode).toBe(204);
  } else {
    await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant!.delegation_id);
  }
  expect((await memberTurn(ownerRun, peer, peerSession, [tool])).offered).not.toContain(tool);
  const denied = await toolCall(await loadRunRow(turn.id), tool, { query: "another search" }) as OperationToolResponse;
  expect(denied.httpStatus).toBe(409);
  const later = await toolCall(await loadRunRow(turn.id), logEvent, {...event, summary: "After revocation"}) as OperationToolResponse;
  expect(later.httpStatus, JSON.stringify(later.body)).toBe(200);
});

/**
 * A later `manual` turn of `user` in the same conversation (the resumed session), through the normal start chain: the
 * repository creates the Run in it offering `tools` (inheriting what the conversation holds, exactly as every Run that
 * joins it does), routing pins its Runtime Profile and the claim starts it. Nothing is rewritten in between. A
 * conversation that holds only Project-bound (Gmail) reads keeps its own runtime: the Run is never frozen for an
 * isolated launch, so the selected runtime stays usable.
 */
async function laterMemberTurn(agentRun: string, user: string, sessionId: string, tools: string[]) {
  const source = (await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`, [agentRun])).rows[0];
  const runs = new PgRunRepository(db.pool, config);
  const created = await runs.createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: source.agent_id,
    user_id: user, mode: "live", run_type: "agent", trigger_origin: "manual", visibility: "private", project_id: project, session_id: sessionId,
    capabilities_json: tools, scenario_tool_allowance: tools });
  const { runRequiresIsolatedLaunch } = await import("../src/modules/runs/sensitiveRuntimeProfile.js");
  expect(created.permission_snapshot_json).not.toHaveProperty("sensitive_conversation");
  expect(runRequiresIsolatedLaunch(created)).toBe(false);
  const routed = await new PgRouteDecisionRepository(db.pool).routeRun(created);
  expect(routed.runtime_profile_id).toEqual(expect.any(String));
  const claim = await runs.claimRunExecution({ run_id: created.id, space_id: space, started_at: new Date().toISOString() });
  expect(claim.outcome, JSON.stringify(claim)).toBe("started");
  const grants = ((await loadRunRow(created.id)).permission_snapshot_json as { tool_grants?: Array<{ action_id: string }> }).tool_grants ?? [];
  return { id: created.id, offered: grants.map((grant) => grant.action_id) };
}

/** The mailbox owner shares read access with the whole Project from their own conversation. */
async function shareWithProject() {
  const connectionId = await connect();
  const { run: ownerRun, agent, session: ownerSession } = await ownerConversation();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const card = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
  as(owner);
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  const [grant] = await listGmailDelegations(db.pool, { spaceId: space, userId: owner });
  return { connectionId, ownerRun, agent, ownerSession, grant: grant! };
}

const APPLICATION_WRITES = ["plugin.phd_application.application.create", "plugin.phd_application.application.update_status",
  "plugin.phd_application.application.record_submission"];
const READ_TOOL = "source.gmail.delegated.read";

/** The editor's Agent creates an application from mail, records progress, then the confirmed submission. */
async function applicationWritesFromMail(turnId: string) {
  const call = async (name: string, args: Record<string, unknown>) => await toolCall(await loadRunRow(turnId), name, args) as OperationToolResponse;
  const created = await call(APPLICATION_WRITES[0]!, { project_id: project, institution: "Mail University", program: "PhD in Mail" });
  if (created.httpStatus !== 200) return { created };
  const applicationId = (created.body as { data: { application_id: string } }).data.application_id;
  const progressed = await call(APPLICATION_WRITES[1]!, { project_id: project, application_id: applicationId, status: "preparing" });
  const submitted = await call(APPLICATION_WRITES[2]!, { project_id: project, application_id: applicationId, evidence: "Portal receipt email from the admissions office." });
  return { created, progressed, submitted, applicationId };
}

/** The editor's later turn of `session` reads the mail under the Project-wide share and saves an application from it. */
async function editorSharedReadTurn(ownerRun: string, session: string) {
  const turn = await laterMemberTurn(ownerRun, peer, session, [READ_TOOL, ...APPLICATION_WRITES]);
  const read = await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  return { ...turn, writes: await applicationWritesFromMail(turn.id) };
}

it("lets a non-owner Project editor create, progress and record a submission after a Project-wide shared read, in that turn and in later turns", async () => {
  const { ownerRun } = await shareWithProject();
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const turn = await memberTurn(ownerRun, peer, peerSession, [READ_TOOL, ...APPLICATION_WRITES]);
  expect(turn.offered).toEqual(expect.arrayContaining([READ_TOOL, ...APPLICATION_WRITES]));
  const read = await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(JSON.stringify(read.body)).toContain(BODY_MARK);
  const same = await applicationWritesFromMail(turn.id);
  for (const response of [same.created, same.progressed, same.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);
  expect(await appRow(same.applicationId!)).toMatchObject({ status: "submitted" });

  // The next turn holds the same read only through the conversation's history.
  const later = await laterMemberTurn(ownerRun, peer, peerSession, APPLICATION_WRITES);
  expect((await loadRunRow(later.id)).context_taint_json).toMatchObject({ plugin_reads: [expect.objectContaining({ owner_user_id: owner })] });
  const next = await applicationWritesFromMail(later.id);
  for (const response of [next.created, next.progressed, next.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);
});

const written = { httpStatus: 200 };

it("never limits a member's later Project writes by the mail their conversation read: individual, shared, ended and unattributed reads", async () => {
  await connect();
  const { run: ownerRun } = await ownerConversation();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });

  const individual = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  as(owner);
  expect((await accept(String(individual.modelResult.proposal_id))).statusCode).toBe(200);
  const scoped = await memberTurn(ownerRun, peer, peerSession, [READ_TOOL, ...APPLICATION_WRITES]);
  expect((await toolCall(await loadRunRow(scoped.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  expect((await applicationWritesFromMail(scoped.id)).submitted).toMatchObject(written);

  // The share ends: no further read, while the conversation that read under it keeps working.
  const [share] = await listGmailDelegations(db.pool, { spaceId: space, userId: owner });
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, share!.delegation_id);
  const later = await laterMemberTurn(ownerRun, peer, peerSession, APPLICATION_WRITES);
  expect((await loadRunRow(later.id)).context_taint_json).toMatchObject({ plugin_reads: [expect.objectContaining({ owner_user_id: owner })] });
  expect((await applicationWritesFromMail(later.id)).submitted).toMatchObject(written);

  // Nor does a read whose owner the server cannot tell.
  const unverified = await laterMemberTurn(ownerRun, peer, peerSession, APPLICATION_WRITES);
  await persistRunContextTaint(db.pool, { runId: unverified.id, spaceId: space, instructingUserId: peer, runVisibility: "private",
    items: [{ ownerUserId: null, visibility: "private" }], pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: null }] });
  expect((await applicationWritesFromMail(unverified.id)).submitted).toMatchObject(written);
});

it("records the mailbox owner's other private content apart from the shared read, in that turn and later turns of its conversation, and reads a summary that cannot tell them apart as such", async () => {
  const { ownerRun } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const conversation = async () => {
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, peer, project]);
    return session;
  };
  const read = async (turnId: string) =>
    expect((await toolCall(await loadRunRow(turnId), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  const sharedRead = async () => {
    const session = await conversation();
    const turn = await memberTurn(ownerRun, peer, session, [READ_TOOL, ...APPLICATION_WRITES]);
    await read(turn.id);
    return { ...turn, session };
  };
  const ownersOtherContent = async (runId: string) => await persistRunContextTaint(db.pool, { runId, spaceId: space, instructingUserId: peer,
    runVisibility: "private", items: [{ ownerUserId: owner, visibility: "private" }] });
  const taint = async (runId: string) => (await loadRunRow(runId)).context_taint_json;

  // A pure shared read: the mailbox owner appears only as the read's owner, kept apart from ordinary content, in that
  // turn and in a later turn the repository creates in the same conversation.
  const pure = await sharedRead();
  expect(await taint(pure.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [] });
  expect((await applicationWritesFromMail(pure.id)).submitted?.httpStatus).toBe(200);
  const pureLater = await laterMemberTurn(ownerRun, peer, pure.session, APPLICATION_WRITES);
  expect(await taint(pureLater.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [],
    plugin_reads: [expect.objectContaining({ owner_user_id: owner, gmail_scope: expect.any(Object) })] });
  expect((await applicationWritesFromMail(pureLater.id)).submitted?.httpStatus).toBe(200);

  // The same owner's ordinary private content (an artifact or retrieved item of theirs) beside the shared read.
  const mixed = await sharedRead();
  await ownersOtherContent(mixed.id);
  expect(await taint(mixed.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
  expect((await applicationWritesFromMail(mixed.id)).created).toMatchObject(written);
  // A read's own merge never clears it.
  await persistRunContextTaint(db.pool, { runId: mixed.id, spaceId: space, instructingUserId: peer, runVisibility: "private",
    items: [{ ownerUserId: owner, visibility: "private", pluginReadOwner: true }] });
  expect((await applicationWritesFromMail(mixed.id)).created).toMatchObject(written);
  // The resumed session still holds that content: a real later Run of the conversation, to which nothing is
  // delivered again, inherits it as ordinary content beside the read.
  const mixedLater = await laterMemberTurn(ownerRun, peer, mixed.session, APPLICATION_WRITES);
  expect(await taint(mixedLater.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
  expect((await applicationWritesFromMail(mixedLater.id)).created).toMatchObject(written);

  // The other order: the owner's content in an earlier turn, the shared read only in a later one.
  const first = await conversation();
  await ownersOtherContent((await memberTurn(ownerRun, peer, first, [])).id);
  const thenRead = await laterMemberTurn(ownerRun, peer, first, [READ_TOOL, ...APPLICATION_WRITES]);
  expect(await taint(thenRead.id)).toMatchObject({ ordinary_owner_user_ids: [owner] });
  await read(thenRead.id);
  expect((await applicationWritesFromMail(thenRead.id)).created).toMatchObject(written);

  // A summary written before the two were recorded apart cannot tell them apart: conservatively refused, and so is
  // every later Run of its conversation.
  const legacy = await sharedRead();
  await db.pool.query(`UPDATE runs SET context_taint_json=context_taint_json-'ordinary_owner_user_ids' WHERE id=$1`, [legacy.id]);
  expect((await applicationWritesFromMail(legacy.id)).created).toMatchObject(written);
  const legacyLater = await laterMemberTurn(ownerRun, peer, legacy.session, APPLICATION_WRITES);
  expect(await taint(legacyLater.id)).toMatchObject({ ordinary_owner_user_ids: [owner] });
  expect((await applicationWritesFromMail(legacyLater.id)).created).toMatchObject(written);
});

it("keeps what the mailbox owner's own turn brought into a conversation when an editor instructs a later turn, weighing it against each turn's own instructing person", async () => {
  const { ownerRun } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const conversation = async () => {
    const session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, peer, project]);
    return session;
  };
  const taint = async (runId: string) => (await loadRunRow(runId)).context_taint_json;
  /** The owner's own turn (a real Run of theirs, created and started like any other) holding what `held` records for it. */
  const ownerTurn = async (session: string, held: Omit<Parameters<typeof persistRunContextTaint>[1], "runId" | "spaceId" | "instructingUserId" | "runVisibility">) => {
    const turn = await laterMemberTurn(ownerRun, owner, session, []);
    await persistRunContextTaint(db.pool, { runId: turn.id, spaceId: space, instructingUserId: owner, runVisibility: "private", ...held });
    return turn;
  };
  /** The editor's later turn of that conversation reads the mail under the share and saves an application from it. */
  const editorTurn = (session: string) => editorSharedReadTurn(ownerRun, session);

  // The owner's turn held only its own framing (their question, the Agent's and Project's instructions): nothing of
  // theirs to protect, so the editor's later shared read writes as in a conversation of their own.
  const framed = await conversation();
  const framing = await ownerTurn(framed, { items: [{ ownerUserId: owner, visibility: "private", turnFraming: true }] });
  expect(await taint(framing.id)).toMatchObject({ ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [] });
  const pure = await editorTurn(framed);
  expect(await taint(pure.id)).toMatchObject({ ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [] });
  for (const response of [pure.writes.created, pure.writes.progressed, pure.writes.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);

  // The owner's own private content (a Note or retrieved item of theirs): no restriction on their own turn, recorded
  // as a source fact all the same, so the editor's later turn inherits it as that owner's ordinary content.
  const privateFirst = await conversation();
  const own = await ownerTurn(privateFirst, { items: [{ ownerUserId: owner, visibility: "private" }] });
  expect(await taint(own.id)).toMatchObject({ non_instructing_owner_user_ids: [], ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [owner] });
  const afterPrivate = await editorTurn(privateFirst);
  expect(await taint(afterPrivate.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
  expect(afterPrivate.writes.created).toMatchObject(written);
  // The owner's next turn is weighed against the owner: their own content is no restriction on it.
  const ownerAgain = await laterMemberTurn(ownerRun, owner, privateFirst, []);
  expect(await taint(ownerAgain.id)).toMatchObject({ ordinary_owner_user_ids: [] });
  // A turn of the owner in between never washes it out of the history for the editor.
  expect((await editorTurn(privateFirst)).writes.created).toMatchObject(written);

  // A personal plugin read of the owner (any plugin: the release gate records the read and its owner's content).
  const personalFirst = await conversation();
  await ownerTurn(personalFirst, { items: [{ ownerUserId: owner, visibility: "private" }],
    pluginReads: [{ plugin_id: "fixture_personal_plugin", data_class: "personal", owner_user_id: owner }] });
  const afterPersonal = await editorTurn(personalFirst);
  expect(await taint(afterPersonal.id)).toMatchObject({ ordinary_owner_user_ids: [owner],
    plugin_reads: expect.arrayContaining([{ plugin_id: "fixture_personal_plugin", data_class: "personal", owner_user_id: owner }]) });
  expect(afterPersonal.writes.created).toMatchObject(written);

  // A personal Memory grant delivered into the owner's turn stays with the conversation whoever instructs next,
  // the owner included: the same person's Memory never leaves through a mail-derived write either.
  const memoryFirst = await conversation();
  const grantId = randomUUID();
  await ownerTurn(memoryFirst, { items: [{ ownerUserId: owner, visibility: "private" }], personalMemoryGrantIds: [grantId] });
  const afterMemory = await editorTurn(memoryFirst);
  expect(await taint(afterMemory.id)).toMatchObject({ personal_memory_grant_ids: [grantId], ordinary_owner_user_ids: [owner] });
  expect(afterMemory.writes.created).toMatchObject(written);
  const ownerAfterMemory = await laterMemberTurn(ownerRun, owner, memoryFirst, APPLICATION_WRITES);
  expect(await taint(ownerAfterMemory.id)).toMatchObject({ personal_memory_grant_ids: [grantId], ordinary_owner_user_ids: [],
    plugin_reads: [expect.objectContaining({ plugin_id: "core:gmail", owner_user_id: owner })] });
  expect((await applicationWritesFromMail(ownerAfterMemory.id)).created).toMatchObject(written);

  // An owner's turn summarized before source owners were recorded cannot say whether their own private content was
  // there: whenever they owned any input, the editor's later turn is refused.
  const legacyFirst = await conversation();
  const legacy = await laterMemberTurn(ownerRun, owner, legacyFirst, []);
  await db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json=$2::jsonb WHERE id=$1`, [legacy.id, JSON.stringify({
    schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: [owner], non_instructing_owner_user_ids: [],
    ordinary_owner_user_ids: [], personal_memory_grant_ids: [] })]);
  const afterLegacy = await editorTurn(legacyFirst);
  expect(await taint(afterLegacy.id)).toMatchObject({ ordinary_owner_user_ids: [owner] });
  expect(afterLegacy.writes.created).toMatchObject(written);

  // An owner's turn summarized while a message's images and file snapshots counted as its framing records an empty
  // source-owner list that proves nothing: the conversation's attachment history decides. The owner attached an image
  // there, so the editor's later turn is refused.
  const unmarkedTurn = async (session: string) => {
    const turn = await laterMemberTurn(ownerRun, owner, session, []);
    await db.pool.query(`UPDATE runs SET has_context_taint=true,context_taint_json=$2::jsonb WHERE id=$1`, [turn.id, JSON.stringify({
      schema_version: 1, narrowest_visibility: "private", input_owner_user_ids: [owner], non_instructing_owner_user_ids: [],
      ordinary_owner_user_ids: [], ordinary_source_owner_user_ids: [], personal_memory_grant_ids: [] })]);
  };
  const attachedFirst = await conversation();
  await unmarkedTurn(attachedFirst);
  const [letter] = await seedConversationMessages(db.pool, { space, session: attachedFirst, messages: [{ id: randomUUID(), role: "user", content: "The admissions letter.", userId: owner }] });
  const media = randomUUID(), sha = "b".repeat(64);
  await db.pool.query(`INSERT INTO conversation_input_media (id,space_id,owner_user_id,filename,media_type,byte_size,sha256,storage_path,lifecycle,message_id,expires_at,claimed_at,created_at)
    VALUES ($1,$2,$3,'letter.png','image/png',1,$4,'media/letter.png','claimed',$5,now()+interval '1 day',now(),now())`, [media, space, owner, sha, letter]);
  await db.pool.query(`INSERT INTO message_input_parts (id,space_id,session_id,message_id,position,kind,media_id,display_name,media_type,byte_size,sha256)
    VALUES ($1,$2,$3,$4,0,'image',$5,'letter.png','image/png',1,$6)`, [randomUUID(), space, attachedFirst, letter, media, sha]);
  const afterAttached = await editorTurn(attachedFirst);
  expect(await taint(afterAttached.id)).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
  expect(afterAttached.writes.created).toMatchObject(written);

  // Where the owner only wrote, the history proves the empty list right: the editor's shared read writes.
  const wroteFirst = await conversation();
  await unmarkedTurn(wroteFirst);
  const afterText = await editorTurn(wroteFirst);
  expect(await taint(afterText.id)).toMatchObject({ ordinary_owner_user_ids: [] });
  for (const response of [afterText.writes.created, afterText.writes.progressed, afterText.writes.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);
});

it("keeps a conversation's source facts in a Room reference copied to the same audience: another person's private content stays recorded there, and the editor's writes still succeed", async () => {
  const { ownerRun, ownerSession } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const rooms = new RoomService(config, db.pool);
  /**
   * The owner's turn in one conversation of a Room both of them read, holding what `items` record; the editor then
   * copies a message of it into another conversation of the same Room: nobody gains access, so no confirmation.
   */
  const copiedAfterOwnerTurn = async (items: Parameters<typeof persistRunContextTaint>[1]["items"]) => {
    const { room, session: source } = await roomConversation([owner, peer]);
    const target = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [target, space, room, project]);
    // The owner's Agent seated in the Room and bound in both conversations, so a turn of either member runs there.
    await seedRoomManager(db.pool, { space, room, agent: (await loadRunRow(ownerRun)).agent_id! });
    for (const session of [source, target]) await bindBackendsAs(ownerSession, session);
    const turn = await laterMemberTurn(ownerRun, owner, source, []);
    await persistRunContextTaint(db.pool, { runId: turn.id, spaceId: space, instructingUserId: owner, runVisibility: "private", items });
    const [said] = await seedConversationMessages(db.pool, { space, session: source, messages: [{ id: randomUUID(), role: "user", content: "About the admissions mail.", userId: owner }] });
    await rooms.attachConversationReferences({ spaceId: space, userId: peer }, room, target, { references: [{ kind: "messages", id: source, item_ids: [said!] }] });
    const copied = (await db.pool.query(`SELECT metadata_json FROM messages WHERE session_id=$1 AND metadata_json->>'room_display'='reference'`, [target])).rows;
    expect(copied).toHaveLength(1);
    return { target, provenance: copied[0].metadata_json.reference };
  };

  // The owner's turn held only its own framing: the copy carries no source fact, and the editor's shared read writes.
  const ordinary = await copiedAfterOwnerTurn([{ ownerUserId: owner, visibility: "private", turnFraming: true }]);
  expect(ordinary.provenance).toMatchObject({ source_facts_version: 2,
    source_facts: { ordinary_source_owner_user_ids: [], personal_memory_grant_ids: [], personal_reads: [] } });
  const usable = await editorSharedReadTurn(ownerRun, ordinary.target);
  for (const response of [usable.writes.created, usable.writes.progressed, usable.writes.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);

  // The owner's turn held their own private content: the copy carries it, so the editor's later turn in the other
  // conversation inherits it as that owner's ordinary content and its mail-derived write is refused there too.
  const restrictedCopy = await copiedAfterOwnerTurn([{ ownerUserId: owner, visibility: "private" }]);
  expect(restrictedCopy.provenance).toMatchObject({ source_facts_version: 2, source_facts: { ordinary_source_owner_user_ids: [owner] } });
  const refusedTurn = await editorSharedReadTurn(ownerRun, restrictedCopy.target);
  expect((await loadRunRow(refusedTurn.id)).context_taint_json).toMatchObject({ non_instructing_owner_user_ids: [owner], ordinary_owner_user_ids: [owner] });
  expect(refusedTurn.writes.created).toMatchObject(written);
});

it("applies a person's approval of an application decision drafted from shared mail after the share is revoked", async () => {
  const { ownerRun, grant } = await shareWithProject();
  // The member decides their own private decision card, which a team Space reserves for its admins.
  await db.pool.query(`UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2`, [space, peer]);
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  deliver({ subject: `${SUBJECT_MARK} Offer`, body: BODY_MARK });
  const propose = "plugin.phd_application.application.propose_status";
  const turn = await memberTurn(ownerRun, peer, peerSession, [READ_TOOL, ...APPLICATION_WRITES, propose]);
  expect((await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "offer", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  const call = async (name: string, args: Record<string, unknown>) => await toolCall(await loadRunRow(turn.id), name, args) as OperationToolResponse;
  const created = await call(APPLICATION_WRITES[0]!, { project_id: project, institution: "Mail University", program: "PhD in Mail" });
  expect(created.httpStatus, JSON.stringify(created.body)).toBe(200);
  const applicationId = (created.body as { data: { application_id: string } }).data.application_id;
  expect((await call(APPLICATION_WRITES[1]!, { project_id: project, application_id: applicationId, status: "ready" })).httpStatus).toBe(200);
  const proposalOf = (response: OperationToolResponse) => {
    expect(response.httpStatus, JSON.stringify(response.body)).toBe(202);
    return String((response.body as { proposal_id: string }).proposal_id);
  };
  const result = async (proposalId: string) => (await db.pool.query(
    `SELECT p.status,o.state,o.http_status,o.result_json FROM proposals p JOIN operation_idempotency o ON o.proposal_id=p.id WHERE p.id=$1`, [proposalId])).rows[0];

  // While the share is live, the approval applies (the pure shared path).
  const submitted = proposalOf(await call(propose, { project_id: project, application_id: applicationId, status: "submitted", result_note: "Portal receipt" }));
  as(peer);
  expect((await accept(submitted)).statusCode).toBe(200);
  expect(await appRow(applicationId)).toMatchObject({ status: "submitted" });
  expect(await result(submitted)).toMatchObject({ status: "accepted", state: "succeeded" });

  // The owner revokes the share before the member approves: the person's decision still applies.
  const decided = proposalOf(await call(propose, { project_id: project, application_id: applicationId, status: "accepted", result_note: "Offer accepted" }));
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant.delegation_id);
  as(peer);
  expect((await accept(decided)).statusCode).toBe(200);
  expect(await appRow(applicationId)).toMatchObject({ status: "accepted" });
  expect(await result(decided)).toMatchObject({ status: "accepted", state: "succeeded" });
});

it("keeps the owner's Applications and Task writes after their consent ends and after digest reads", async () => {
  const connectionId = await connect();
  const { run: ownerRun, session } = await ownerConversation();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const tools = [...APPLICATION_WRITES, "task.create"];
  const generation = (await db.pool.query(`SELECT generation FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0].generation;
  const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
  const consent = () => new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
    { consentId: "core:gmail", projectId: project, connectionId, generation, purpose: "on_demand_read" });
  const call = async (turnId: string, name: string, args: Record<string, unknown>) => await toolCall(await loadRunRow(turnId), name, args) as OperationToolResponse;

  // Ordinary writes of a turn that read no mail are unaffected.
  const plain = await memberTurn(ownerRun, owner, session, tools);
  const created = await call(plain.id, APPLICATION_WRITES[0]!, { project_id: project, institution: "Mail University", program: "PhD in Mail" });
  expect(created.httpStatus, JSON.stringify(created.body)).toBe(200);
  const applicationId = (created.body as { data: { application_id: string } }).data.application_id;
  expect((await call(plain.id, "task.create", { title: "Prepare documents" })).httpStatus).toBe(201);

  // The owner's turn recorded a read of their own mailbox under an on-demand consent, as its release records it.
  const original = await consent();
  const turn = await memberTurn(ownerRun, owner, session, tools);
  await persistRunContextTaint(db.pool, { runId: turn.id, spaceId: space, instructingUserId: owner, runVisibility: "private",
    items: [{ ownerUserId: owner, visibility: "private", pluginReadOwner: true }],
    pluginReads: [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner, gmail_scope: { project_id: project, grant_id: original } }] });
  expect((await call(turn.id, "task.create", { title: "Interview follow-up" })).httpStatus).toBe(201);

  // The consent ends.
  as(owner);
  await ok(action("plugin_data_grant.revoke", { grant_id: original }));
  expect((await call(turn.id, APPLICATION_WRITES[1]!, { project_id: project, application_id: applicationId, status: "preparing" })).httpStatus).toBe(200);
  expect((await call(turn.id, "task.create", { title: "Another follow-up" })).httpStatus).toBe(201);

  // A context holding digest mail (or the automation's ledger) writes the same.
  const digest = await memberTurn(ownerRun, owner, session, tools);
  await persistRunContextTaint(db.pool, { runId: digest.id, spaceId: space, instructingUserId: owner, runVisibility: "private",
    items: [{ ownerUserId: owner, visibility: "private", pluginReadOwner: true }],
    pluginReads: [{ plugin_id: "core:gmail_digest", data_class: "sensitive", owner_user_id: owner }] });
  expect(await call(digest.id, APPLICATION_WRITES[1]!, { project_id: project, application_id: applicationId, status: "ready" })).toMatchObject(written);
  expect(await call(digest.id, "task.create", { title: "Digest follow-up" })).toMatchObject({ httpStatus: 201 });
});

it("decides application writes after a mail read by current write authority alone: a viewer is refused; another Project's read, a revoked share and mixed sources change nothing", async () => {
  const { ownerRun, grant } = await shareWithProject();
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  deliver({ subject: `${SUBJECT_MARK} Interview`, body: BODY_MARK });
  const read = async () => {
    const turn = await memberTurn(ownerRun, peer, peerSession, [READ_TOOL, ...APPLICATION_WRITES]);
    expect((await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "interview", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
    return turn;
  };
  const extra = async (runId: string, pluginRead: Parameters<typeof persistRunContextTaint>[1]["pluginReads"]) => persistRunContextTaint(db.pool, {
    runId, spaceId: space, instructingUserId: peer, runVisibility: "private", items: [{ ownerUserId: admin, visibility: "private", pluginReadOwner: true }], pluginReads: pluginRead });

  // A read-only member keeps the hidden 404 of missing write authority.
  const turn = await read();
  await db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [project, peer]);
  expect((await applicationWritesFromMail(turn.id)).created).toMatchObject({ httpStatus: 404 });
  await db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [project, peer]);

  // Another Project's read, carried into this conversation.
  const crossProject = await read();
  await extra(crossProject.id, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: owner, gmail_scope: { project_id: randomUUID(), grant_id: grant.delegation_id } }]);
  expect((await applicationWritesFromMail(crossProject.id)).created).toMatchObject(written);

  // Mixed sources: another person's owner-only Gmail consent, or another restricted source, beside the shared read.
  const ownerOnly = await read();
  await extra(ownerOnly.id, [{ plugin_id: "core:gmail", data_class: "sensitive", owner_user_id: admin, gmail_scope: { project_id: project, grant_id: randomUUID() } }]);
  expect((await applicationWritesFromMail(ownerOnly.id)).created).toMatchObject(written);
  const otherSource = await read();
  await extra(otherSource.id, [{ plugin_id: "finance_ledger", data_class: "sensitive", owner_user_id: admin }]);
  expect((await applicationWritesFromMail(otherSource.id)).created).toMatchObject(written);

  // Revoked: one refusal for every write, the contact and Task entries included.
  const freshSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [freshSession, space, peer, project]);
  const contactCreate = "plugin.phd_application.contact.create";
  const fresh = await memberTurn(ownerRun, peer, freshSession, [READ_TOOL, ...APPLICATION_WRITES, contactCreate, "task.create"]);
  expect((await toolCall(await loadRunRow(fresh.id), READ_TOOL, { query: "interview", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  const created = await applicationWritesFromMail(fresh.id);
  expect(created.submitted?.httpStatus).toBe(200);
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant.delegation_id);
  const call = async (name: string, args: Record<string, unknown>) => await toolCall(await loadRunRow(fresh.id), name, args) as OperationToolResponse;
  expect(await call(APPLICATION_WRITES[0]!, { project_id: project, institution: "After", program: "Revocation" })).toMatchObject(written);
  expect(await call(contactCreate, { project_id: project, name: "Supervisor", role: "supervisor" })).toMatchObject(written);
  expect(await call("task.create", { title: "Interview follow-up" })).toMatchObject({ httpStatus: 201 });
});

it("ADR 0035 §4: the owner lets one Project member read within a scope on one card; every read is scoped, rechecked per send and at release, and ends at once", async () => {
  const connectionId = await connect();
  const logEvent = "plugin.phd_application.contact.log_event";
  await ok(action("official_plugin.project_binding.bind", {plugin_id: "phd_application", project_id: project}));
  const {contact_id} = await ok(action("plugin.phd_application.contact.create", {project_id: project, name: "Project supervisor", role: "supervisor"}));
  const { run: ownerRun, agent } = await ownerConversation();
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: project, agentId: agent, userId: owner });
  // Only a member who reads the Project, named as the owner said it.
  expect((await proposeGmailDelegation(db.pool, ownerRun, space, { member: admin, query_scope: "label:applications" }, randomUUID())).modelResult).toMatchObject({ ok: false, error: "gmail_delegation_member_unknown" });
  expect((await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:apps) OR (in:anywhere" }, randomUUID())).modelResult).toMatchObject({ ok: false, error: "gmail_delegation_scope_invalid" });
  const drafted = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
  const card = (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(card).toMatchObject({ proposal_type: "gmail_read_delegation", visibility: "private", owner_user_id: owner });
  for (const text of ["Lets Lin Peer read and search owner@gmail.example", "“label:applications”", "Read-only", "including people who join later", "ends by itself when either of you leaves the Project"])
    expect(card.summary).toContain(text);
  // Before acceptance the member is not offered the tool; only the owner decides the card.
  const peerSession = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [peerSession, space, peer, project]);
  expect((await memberTurn(ownerRun, peer, peerSession, ["source.gmail.delegated.read"])).offered).not.toContain("source.gmail.delegated.read");
  as(peer);
  expect((await accept(card.id)).statusCode).toBe(404);
  as(owner);
  expect((await accept(card.id)).statusCode).toBe(200);
  const delegation = (await db.pool.query(`SELECT * FROM gmail_read_delegations WHERE proposal_id=$1`, [card.id])).rows[0];
  expect(delegation).toMatchObject({ status: "active", grantee_user_id: peer, query_scope: "label:applications", project_id: project });

  // The member's own turn in their conversation of the Project: offered, and every search carries the owner's scope.
  deliver({ subject: `${SUBJECT_MARK} Interview`, body: `${BODY_MARK} Interview on Friday` });
  const first = await memberTurn(ownerRun, peer, peerSession, ["source.gmail.delegated.read", logEvent]);
  expect(first.offered).toContain("source.gmail.delegated.read");
  expect(first.offered).toContain(logEvent);
  const before = google.calls.length;
  const read = await toolCall(await loadRunRow(first.id), "source.gmail.delegated.read", { query: "interview", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(JSON.stringify(read.body)).toContain(BODY_MARK);
  const list = google.calls.slice(before).map((call) => new URL(call.url)).find((url) => url.pathname.endsWith("/messages"))!;
  expect(list.searchParams.get("q")).toBe("(label:applications) (interview) -in:drafts -in:chats -in:spam -in:trash");
  // The owner's mail in the member's Run: the owner is its data owner, never the member.
  const taint = (await loadRunRow(first.id)).context_taint_json as { plugin_reads: unknown[]; non_instructing_owner_user_ids: string[] };
  expect(taint.plugin_reads).toEqual([expect.objectContaining({ plugin_id: "core:gmail", owner_user_id: owner, gmail_scope: { project_id: project, grant_id: delegation.id } })]);
  expect(taint.non_instructing_owner_user_ids).toContain(owner);
  expect((await db.pool.query(`SELECT owner_user_id,actor_user_id,operation,delegation_id,item_count FROM gmail_read_audit_events WHERE operation='delegated_read'`)).rows)
    .toEqual([{ owner_user_id: owner, actor_user_id: peer, operation: "delegated_read", delegation_id: delegation.id, item_count: 1 }]);
  expect((await listGmailDelegations(db.pool, { spaceId: space, userId: owner }))[0]).toMatchObject({ delegation_id: delegation.id, read_count: 1, grantee_name: "Lin Peer", last_used_at: expect.any(String) });
  const scopedWrite = await toolCall(await loadRunRow(first.id), logEvent, {project_id: project, contact_id,
    occurred_on: "2026-12-01", channel: "email", direction: "inbound", summary: "Scope-only read", response: "replied"}) as OperationToolResponse;
  expect(scopedWrite.httpStatus, JSON.stringify(scopedWrite.body)).toBe(200);
  // Words that could close the owner's scope never reach Google.
  const sent = google.calls.length;
  const escape = await toolCall(await loadRunRow(first.id), "source.gmail.delegated.read", { query: "x) OR (in:anywhere" }) as OperationToolResponse;
  expect(escape.httpStatus).toBe(422);
  expect(JSON.stringify(escape.body)).toContain("gmail_delegation_query_invalid");
  expect(google.calls.length).toBe(sent);
  // The owner's own turn is not a delegated read.
  expect((await memberTurn(ownerRun, owner, peerSession, ["source.gmail.delegated.read"])).offered).not.toContain("source.gmail.delegated.read");

  // Revoked between Gmail's answer and the release: the read delivers nothing.
  const second = await memberTurn(ownerRun, peer, peerSession, ["source.gmail.delegated.read"]);
  beforeGoogle = async (url) => {
    if (!/\/messages\/[0-9a-f]+$/.test(new URL(url).pathname)) return;
    beforeGoogle = null;
    as(owner);
    expect((await action("source.gmail.delegation.revoke", { delegation_id: delegation.id })).statusCode).toBe(200);
  };
  const late = await toolCall(await loadRunRow(second.id), "source.gmail.delegated.read", { query: "interview", max_messages: 1 }) as OperationToolResponse;
  expect(late.httpStatus).toBe(409);
  expect((late.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code).toBe("gmail_delegation_ended");
  expect(JSON.stringify(late.body)).not.toContain(BODY_MARK);
  expect(((await loadRunRow(second.id)).context_taint_json as { plugin_reads?: unknown[] } | null)?.plugin_reads ?? []).toEqual([]);
  expect((await db.pool.query(`SELECT status,end_reason FROM gmail_read_delegations WHERE id=$1`, [delegation.id])).rows[0]).toEqual({ status: "revoked", end_reason: "gmail_delegation_revoked" });
  // After revocation: not offered, and nothing is sent to Google.
  const third = await memberTurn(ownerRun, peer, peerSession, ["source.gmail.delegated.read"]);
  expect(third.offered).not.toContain("source.gmail.delegated.read");

  // A new card: then the member leaving the Project ends it in the membership writer's transaction, before the next send.
  const redraft = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  expect((await accept(String(redraft.modelResult.proposal_id))).statusCode).toBe(200);
  const renewed = (await db.pool.query(`SELECT id FROM gmail_read_delegations WHERE status='active'`)).rows[0].id;
  const fourth = await memberTurn(ownerRun, peer, peerSession, ["source.gmail.delegated.read"]);
  beforeGoogle = async (url) => {
    if (!new URL(url).pathname.endsWith("/messages")) return;
    beforeGoogle = null;
    await new PgProjectRepository(db.pool).removeMember({ spaceId: space, userId: owner }, project, peer, endProjectDataConsents);
  };
  const removed = await toolCall(await loadRunRow(fourth.id), "source.gmail.delegated.read", { query: "interview", max_messages: 1 }) as OperationToolResponse;
  expect(removed.httpStatus).not.toBe(200);
  expect(JSON.stringify(removed.body)).not.toContain(BODY_MARK);
  expect((await db.pool.query(`SELECT status,end_reason FROM gmail_read_delegations WHERE id=$1`, [renewed])).rows[0]).toEqual({ status: "revoked", end_reason: "gmail_delegation_member_left" });

  // Turning Agent reads off ends every delegation of the mailbox.
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, peer]);
  const third_ = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "from:@uni.example" }, randomUUID());
  expect((await accept(String(third_.modelResult.proposal_id))).statusCode).toBe(200);
  await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  expect((await db.pool.query(`SELECT status,end_reason FROM gmail_read_delegations WHERE query_scope='from:@uni.example'`)).rows[0]).toEqual({ status: "revoked", end_reason: "gmail_delegation_connection_ended" });
});

it("ADR 0035 §1: continues facts unlocked by a later successful delivery using live application visibility and Room audience", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession, hostId } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, { effects: ["interview", "rejected"] }, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const oxford = await application("University of Oxford", "DPhil in Engineering");
  const mit = await application("MIT", "SM in EECS");
  const notices = async () => (await db.pool.query(`SELECT content,metadata_json FROM messages WHERE session_id=$1 AND role='system' ORDER BY created_at`, [room.session])).rows;
  const kept = async () => (await db.pool.query(`SELECT application_id,posted_delivery_id FROM gmail_application_shared_results WHERE digest_id=$1 ORDER BY recorded_at,id`, [digest.id])).rows;
  /** One delivery of the automation: started, launched and its frozen mail read, as the scheduler and runtime do. */
  const delivery = async () => {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    const started = await startGmailDigestDelivery(db.pool, config, digest.id);
    expect(started, JSON.stringify({ digest: (await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0], mail: await items(digest.id) })).toBe("started");
    const row = (await db.pool.query(`SELECT id,run_id FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digest.id])).rows[0];
    const { loadRun, call } = await launch(privateRun, row.run_id, hostId);
    expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
    const apply = async (applicationId: string, message: Mail, status: string) => expect((await call("plugin.phd_application.mail_fact.apply", {
      project_id: project, application_id: applicationId, expected_revision: (await appRow(applicationId)).revision,
      source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status } })).httpStatus).toBe(200);
    const settle = async (status: "succeeded" | "failed") => {
      await db.pool.query(`UPDATE runs SET status=$2 WHERE id=$1`, [row.run_id, status]);
      const settled = await settleGmailDigestRun(db.pool, config, await loadRun(), status === "succeeded" ? "Checked the new mail." : null, (tx, content) =>
        new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, row.run_id, { content }));
      // The conversation's turn ends with the Run, as the runtime's outcome and the chat finalizer release it.
      const ended = await loadRun();
      expect((await recordHostThreadOutcome(config, ended.host_task_thread_id!, ended, status === "succeeded")).claim).toBe("released");
      if (status === "succeeded") await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,created_at)
        VALUES ($1,$2,$3::varchar,(SELECT COALESCE(max(event_index),0)+1 FROM run_events WHERE run_id=$3::varchar),'chat_completed','succeeded',now())`, [randomUUID(), space, row.run_id]);
      return settled;
    };
    return { id: row.id as string, apply, settle };
  };

  // A: two facts are committed on shared applications, then the delivery fails: nothing is posted, and nothing is lost.
  const [m1, m2, m3] = await newMail(connectionId, digest.id, 3);
  const a = await delivery();
  await a.apply(eth, m1!, "interview");
  await a.apply(oxford, m2!, "rejected");
  await a.settle("failed");
  expect(await notices()).toEqual([]);
  expect(await kept()).toEqual([{ application_id: eth, posted_delivery_id: null }, { application_id: oxford, posted_delivery_id: null }]);

  // Oxford is made private before any notice: its committed result is never posted. B retries the same mail (the
  // earlier fact is a replay and keeps nothing twice) and records a new one; then a reader outside the Project joins
  // the Room before B settles, so B's success posts nothing and every result waits.
  await db.pool.query(`UPDATE plugin_phd_application.applications SET project_shared=false WHERE id=$1`, [oxford]);
  const b = await delivery();
  await b.apply(eth, m1!, "interview");
  await b.apply(mit, m3!, "interview");
  const outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: outsider });
  const outsiderRow = randomUUID();
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [outsiderRow, space, room.room, outsider]);
  expect(await b.settle("succeeded")).not.toBeNull();
  expect(await notices()).toEqual([]);
  expect((await kept()).map((row) => row.posted_delivery_id)).toEqual([null, null, null]);

  // The outsider leaves and ETH is renamed. The scheduler continues B's notice using current labels
  // for ETH and MIT and drops the result for Oxford, which is now private.
  await db.pool.query(`DELETE FROM room_user_members WHERE id=$1`, [outsiderRow]);
  await db.pool.query(`UPDATE plugin_phd_application.applications SET program='PhD in Informatics' WHERE id=$1`, [eth]);
  await newMail(connectionId, digest.id, 1);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL WHERE id=$1`, [digest.id]);
  expect(await startDueGmailDigests(db.pool, config)).toBe(0);
  const posted = await notices();
  expect(posted).toHaveLength(1);
  expect(posted[0].metadata_json).toMatchObject({ execution_event: "gmail_application_updates", execution_details: { delivery_id: b.id, results: 2 } });
  expect(posted[0].content).toContain("ETH Zurich · PhD in Informatics: status interview (was planning)");
  expect(posted[0].content).toContain("MIT · SM in EECS: status interview");
  for (const hidden of ["Oxford", "rejected", "PhD in Computer Science"]) expect(posted[0].content).not.toContain(hidden);
  expect(await kept()).toEqual([{ application_id: eth, posted_delivery_id: b.id }, { application_id: mit, posted_delivery_id: b.id }]);

  // The waiting mail can now settle without repeating the notice.
  const c = await delivery();
  expect(await c.settle("succeeded")).not.toBeNull();
  expect(await notices()).toHaveLength(1);
});

it("ADR 0035 §1: continues settled notices under live authority before new Runs can fail and pause the automation", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run, session, hostId } = await ownerConversation();
  const room = await ownerRoomTurn(run, session, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, { effects: ["interview", "deadline"] }, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT id,session_id FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  const target = await application("Example University", "PhD");
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const delivery = await runningDelivery(digest.id);
  const { call, loadRun } = await launch(run, delivery.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = async (applicationId: string, effect: Record<string, string>) => {
    const result = await call("plugin.phd_application.mail_fact.apply", {
      project_id: project, application_id: applicationId, expected_revision: (await appRow(applicationId)).revision,
      source: { kind: "gmail", message_id: mail!.id, received_at: iso(mail!.at) }, effect,
    });
    expect(result.httpStatus).toBe(200);
    return (result.body as { data: Record<string, unknown> }).data;
  };

  // Same message, application and date: only the business fact distinguishes these deadlines.
  const dueOn = "2027-01-20";
  const funding = { kind: "deadline", deadline_kind: "funding", due_on: dueOn };
  const references = { kind: "deadline", deadline_kind: "references", due_on: dueOn };
  for (const effect of [funding, references]) {
    expect(await apply(target, effect)).toMatchObject({ outcome: "recorded", replayed: false, deadline_kind: effect.deadline_kind });
  }
  for (let i = 0; i < 49; i++) {
    const other = await application(`Synthetic university ${i}`, "PhD");
    expect(await apply(other, { kind: "status", status: "interview" })).toMatchObject({ outcome: "recorded", replayed: false });
  }
  const legacy = await application("Legacy University", "PhD");
  expect(await apply(legacy, funding)).toMatchObject({ outcome: "recorded", replayed: false });
  for (const effect of [funding, references]) {
    expect(await apply(target, effect)).toMatchObject({ outcome: "recorded", replayed: true });
  }
  const rows = async () => (await db.pool.query(`SELECT id,fact_id,deadline_kind,posted_delivery_id
    FROM gmail_application_shared_results WHERE digest_id=$1 ORDER BY recorded_at,id`, [digest.id])).rows;
  const notices = async () => (await db.pool.query(`SELECT content,metadata_json FROM messages WHERE session_id=$1 AND role='system'`, [room.session])).rows;
  const before = await rows();
  expect(before).toHaveLength(52);
  expect(new Set(before.map(row => row.fact_id)).size).toBe(52);
  expect(before.slice(0, 2).map(row => row.deadline_kind)).toEqual(["funding", "references"]);
  // An existing row from before the migration remains deliverable with its original effect and posting state.
  await db.pool.query(`UPDATE gmail_application_shared_results SET fact_id=NULL,deadline_kind=NULL WHERE id=$1`, [before[51].id]);

  await db.pool.query(`UPDATE runs SET status='succeeded' WHERE id=$1`, [delivery.run_id]);
  const settledRun = await loadRun();
  const settle = () => settleGmailDigestRun(db.pool, config, settledRun, "Checked the new mail.", (tx, content) =>
    new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, delivery.run_id, { content }));
  await ok(action("official_plugin.project_binding.unbind", { plugin_id: "phd_application", project_id: project }));
  expect(await settle()).not.toBeNull();
  await settle();
  expect((await rows()).filter(row => row.posted_delivery_id === null)).toHaveLength(52);
  expect(await notices()).toHaveLength(0);
  expect(await items(digest.id)).toEqual([expect.objectContaining({ status: "done" })]);

  const tick = async () => {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL WHERE id=$1`, [digest.id]);
    expect(await startDueGmailDigests(db.pool, config)).toBe(0);
  };
  const requestsBeforeRecovery = google.calls.length;
  await tick();
  expect(await notices()).toHaveLength(0);
  expect((await db.pool.query(`SELECT next_run_at > now() AS deferred FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].deferred).toBe(true);

  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await tick();
  expect((await notices()).map(row => row.metadata_json.execution_details.results)).toEqual([50]);

  await withTransaction(db.pool, (tx) => pluginServiceFor(config).disablePlugin(tx, "phd_application", space, owner));
  await tick();
  expect(await notices()).toHaveLength(1);
  expect((await rows()).filter(row => row.posted_delivery_id === null)).toHaveLength(2);
  expect((await db.pool.query(`SELECT next_run_at > now() AS deferred FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].deferred).toBe(true);
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, owner, {}));
  const outsider = randomUUID(), membership = randomUUID();
  await seedSpaceMember(db.pool, { space, user: outsider });
  await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [membership, space, room.room, outsider]);
  await tick();
  expect(await notices()).toHaveLength(1);
  expect(google.calls).toHaveLength(requestsBeforeRecovery);
  await db.pool.query(`DELETE FROM room_user_members WHERE id=$1`, [membership]);

  // The next mail can start on the confirmed runtime, but its Run will never succeed.
  const [laterMail] = await newMail(connectionId, digest.id, 1);
  const settled = await loadRun();
  expect((await recordHostThreadOutcome(config, settled.host_task_thread_id!, settled, true)).claim).toBe("released");
  await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,created_at)
    VALUES ($1,$2,$3::varchar,(SELECT COALESCE(max(event_index),0)+1 FROM run_events WHERE run_id=$3::varchar),'chat_completed','succeeded',now())`, [randomUUID(), space, settled.id]);
  const requests = google.calls.length;
  await tick();
  expect(await notices()).toHaveLength(2);
  expect(google.calls).toHaveLength(requests);
  expect(await runningDelivery(digest.id)).toBeUndefined();
  expect((await items(digest.id)).find(row => row.google_message_id === laterMail!.id)?.status).toBe("pending");
  // The continuation consumed this interval even though mail is waiting.
  expect(await startDueGmailDigests(db.pool, config)).toBe(0);

  for (let attempt = 1; attempt <= 3; attempt++) {
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digest.id]);
    expect(await startDueGmailDigests(db.pool, config)).toBe(1);
    const fresh = await runningDelivery(digest.id);
    const failed = await launch(run, fresh.run_id, hostId);
    expect((await failed.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
    await db.pool.query(`UPDATE runs SET status='failed' WHERE id=$1`, [fresh.run_id]);
    const failedRun = await failed.loadRun();
    expect(await settleGmailDigestRun(db.pool, config, failedRun, null, async () => null)).toBeNull();
    expect((await recordHostThreadOutcome(config, failedRun.host_task_thread_id!, failedRun, false)).claim).toBe("released");
  }
  expect((await db.pool.query(`SELECT status,failure_count FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])
    .toEqual({ status: "paused", failure_count: 3 });
  expect((await items(digest.id)).find(row => row.google_message_id === laterMail!.id)).toMatchObject({ status: "failed", attempts: 3 });
  await tick();
  expect((await rows()).every(row => row.posted_delivery_id === delivery.id)).toBe(true);
  const posted = await notices();
  expect(posted.map(row => row.metadata_json.execution_details.results).sort((a, b) => a - b)).toEqual([2, 50]);
  expect(new Set(posted.map(row => row.metadata_json.execution_event_key)).size).toBe(2);
  const body = posted.map(row => row.content).join("\n");
  for (const kind of ["funding", "references"]) expect(body).toContain(`${kind} deadline added for ${dueOn}`);
  expect(body).toContain(`Legacy University · PhD: deadline added for ${dueOn}`);
  for (const marker of [SUBJECT_MARK, BODY_MARK]) expect(body).not.toContain(marker);
});

it("ADR 0035 §4: in a Room, a reader outside the Project who joins between two Gmail sends of a delegated read stops it before the next send; nothing is released", async () => {
  await connect();
  const { run: ownerRun } = await ownerConversation();
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  const drafted = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const delegation = (await db.pool.query(`SELECT id FROM gmail_read_delegations WHERE status='active'`)).rows[0].id as string;
  // The member's own turn in a Room of the Project, read by the Room's members.
  const room = await roomConversation([owner, peer]);
  const turn = await memberTurn(ownerRun, peer, room.session, ["source.gmail.delegated.read"]);
  expect(turn.offered).toContain("source.gmail.delegated.read");
  await db.pool.query(`UPDATE runs SET visibility='selected_users' WHERE id=$1`, [turn.id]);
  deliver({ subject: `${SUBJECT_MARK} Interview one`, body: `${BODY_MARK} first interview` });
  deliver({ subject: `${SUBJECT_MARK} Interview two`, body: `${BODY_MARK} second interview` });
  const outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: outsider });
  const outsiderRow = randomUUID();
  let messageSends = 0;
  beforeGoogle = async (url) => {
    if (!/\/messages\/[0-9a-f]+$/.test(new URL(url).pathname)) return;
    messageSends += 1;
    // Between the page's first and second message: someone who is not in the Project joins the Room.
    if (messageSends === 1) await db.pool.query(`INSERT INTO room_user_members (id,space_id,room_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
      [outsiderRow, space, room.room, outsider]);
  };
  const read = await toolCall(await loadRunRow(turn.id), "source.gmail.delegated.read", { query: "interview", max_messages: 2 }) as OperationToolResponse;
  beforeGoogle = null;
  expect(read.httpStatus).toBe(409);
  expect((read.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code).toBe("gmail_delegation_audience_outside_project");
  expect(JSON.stringify(read.body)).not.toContain(BODY_MARK);
  expect(messageSends).toBe(1);
  expect(((await loadRunRow(turn.id)).context_taint_json as { plugin_reads?: unknown[] } | null)?.plugin_reads ?? []).toEqual([]);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_read_audit_events WHERE operation='delegated_read'`)).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT read_count FROM gmail_read_delegations WHERE id=$1`, [delegation])).rows[0].read_count).toBe(0);
  // While the outsider reads the Room nothing is sent at all; once they leave, the member reads again.
  const before = google.calls.length;
  const blocked = await toolCall(await loadRunRow(turn.id), "source.gmail.delegated.read", { query: "interview", max_messages: 2 }) as OperationToolResponse;
  expect(JSON.stringify(blocked.body)).toContain("gmail_delegation_audience_outside_project");
  expect(google.calls.length).toBe(before);
  await db.pool.query(`DELETE FROM room_user_members WHERE id=$1`, [outsiderRow]);
  const again = await toolCall(await loadRunRow(turn.id), "source.gmail.delegated.read", { query: "interview", max_messages: 2 }) as OperationToolResponse;
  expect(again.httpStatus, JSON.stringify(again.body)).toBe(200);
  expect((again.body.data as { items: unknown[] }).items).toHaveLength(2);
});

/**
 * A turn as a conversation creates it: the real allowance of a direct chat or Room of the Project
 * (`conversationToolGrantInput`), the Run created through the repository (snapshot, inherited taint), routed and
 * claimed. `trigger` other than `manual` (a background turn) is only created: its snapshot is what is checked.
 */
async function conversationTurn(agentRun: string, user: string, sessionId: string, options: { roomId?: string; trigger?: "manual" | "automation" } = {}) {
  const { conversationToolGrantInput } = await import("../src/modules/systemActions/scenarioToolAllowance.js");
  const allowance = conversationToolGrantInput({ project_id: project, room_id: options.roomId ?? null, direct_chat: !options.roomId });
  const source = (await db.pool.query(`SELECT agent_id FROM runs WHERE id=$1`, [agentRun])).rows[0];
  const runs = new PgRunRepository(db.pool, config);
  const created = await runs.createQueuedRun({ execution_kind: "agent", space_id: space, agent_id: source.agent_id,
    user_id: user, mode: "live", run_type: "agent", trigger_origin: options.trigger ?? "manual", visibility: "private", project_id: project, session_id: sessionId,
    capabilities_json: [...allowance.capabilities_json], scenario_tool_allowance: allowance.scenario_tool_allowance });
  const offered = ((created.permission_snapshot_json as { tool_grants?: Array<{ action_id: string }> }).tool_grants ?? []).map((grant) => grant.action_id);
  if ((options.trigger ?? "manual") !== "manual") return { id: created.id, offered };
  await new PgRouteDecisionRepository(db.pool).routeRun(created);
  const claim = await runs.claimRunExecution({ run_id: created.id, space_id: space, started_at: new Date().toISOString() });
  expect(claim.outcome, JSON.stringify(claim)).toBe("started");
  return { id: created.id, offered };
}

const privateSession = async (user: string, projectId = project) => {
  const session = randomUUID();
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, user, projectId]);
  return session;
};
const sharedReads = async () => (await db.pool.query(`SELECT actor_user_id,delegation_id,item_count FROM gmail_read_audit_events WHERE operation='delegated_read' ORDER BY accessed_at`)).rows;
const applicationCount = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM plugin_phd_application.applications WHERE project_id=$1`, [project])).rows[0].n as number;
const refusalCode = (response: OperationToolResponse) => (response.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code;
const MAIL_TOOL = "source.gmail.mail.read";
const LIST_TOOL = "source.gmail.delegation.list";
const GET_APPLICATION = "plugin.phd_application.application.get";

it("single shared mailbox: a member's direct request finds the Project share, reads the mail, records application facts and reads them back through the Agent tool gateway", async () => {
  const { ownerRun, grant } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });

  // Identification: the member's turn, created as a conversation creates it, is offered the shared read — not
  // their own mailbox read (they have none) — and the owner's grant list is no Project state for them.
  const turn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(turn.offered).toEqual(expect.arrayContaining([READ_TOOL, ...APPLICATION_WRITES, GET_APPLICATION]));
  expect(turn.offered).not.toContain(MAIL_TOOL);
  const listed = await toolCall(await loadRunRow(turn.id), LIST_TOOL, {}) as { ok: boolean; error?: string; delegations?: unknown };
  expect(listed).toMatchObject({ ok: false, error: "gmail_delegation_no_owned_mailbox" });
  expect(listed).not.toHaveProperty("delegations");
  const updates = await listGmailApplicationUpdates(db.pool, config, turn.id, space);
  expect(updates.modelResult.next_step).toContain(READ_TOOL);

  // Read: no mailbox named, the one shared mailbox is read under the Project-wide grant, unscoped.
  const before = google.calls.length;
  const read = await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(read.body).toMatchObject({ data: { mailbox_email: "owner@gmail.example", items: [expect.objectContaining({ subject: `${SUBJECT_MARK} Application received` })] } });
  const list = google.calls.slice(before).map((call) => new URL(call.url)).find((url) => url.pathname.endsWith("/messages"));
  expect(list?.searchParams.get("q")).toBe("application -in:drafts -in:chats -in:spam -in:trash");
  expect(await sharedReads()).toEqual([{ actor_user_id: peer, delegation_id: grant.delegation_id, item_count: 1 }]);
  expect((await loadRunRow(turn.id)).context_taint_json).toMatchObject({
    plugin_reads: [expect.objectContaining({ owner_user_id: owner, gmail_scope: { project_id: project, grant_id: grant.delegation_id } })],
  });

  // Write and read back: the editor records the application from the mail, then reads it back in the same turn.
  const writes = await applicationWritesFromMail(turn.id);
  for (const response of [writes.created, writes.progressed, writes.submitted]) expect(response?.httpStatus, JSON.stringify(response?.body)).toBe(200);
  const back = await toolCall(await loadRunRow(turn.id), GET_APPLICATION, { project_id: project, application_id: writes.applicationId! }) as OperationToolResponse;
  expect(back.httpStatus, JSON.stringify(back.body)).toBe(200);
  expect(JSON.stringify(back.body)).toContain("Mail University");
  expect(await appRow(writes.applicationId!)).toMatchObject({ status: "submitted" });

  // The mailbox owner's own turn reads their own mailbox under their own authorization, never through their share.
  const ownTurn = await conversationTurn(ownerRun, owner, await privateSession(owner));
  expect(ownTurn.offered).toContain(MAIL_TOOL);
  expect(ownTurn.offered).not.toContain(READ_TOOL);
});

it("single shared mailbox: failed pages report safe diagnostics and can resume without repeating delivered mail", async () => {
  const { ownerRun } = await shareWithProject();
  const first = deliver();
  const middle = deliver();
  const last = deliver();
  const turn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  const run = await loadRunRow(turn.id);
  const pageToken = "private-test-page-token";
  const query = "private-test-query";
  let blockListing = false;
  let rateLimited = false;
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (!url.pathname.endsWith("/messages")) return stub(String(input), init);
    if (!url.searchParams.has("pageToken")) return json({ messages: [{ id: first.id }], nextPageToken: pageToken });
    expect(url.searchParams.get("pageToken")).toBe(pageToken);
    if (blockListing) throw new Error(BODY_MARK);
    if (rateLimited) return new Response(JSON.stringify({ error: { errors: [{ reason: "userRateLimitExceeded" }] } }),
      { status: 429, headers: { "retry-after": "60" } });
    return json({ messages: [{ id: middle.id }, { id: last.id }] });
  });
  const read = (args: Record<string, unknown>, id = randomUUID()) =>
    new CliAgentToolTransport(config).call(run, { id, name: READ_TOOL, arguments: args }) as Promise<OperationToolResponse>;
  const firstPage = { query, max_messages: 2 };
  expect(await read(firstPage)).toMatchObject({
    httpStatus: 200, body: { data: { items: [{ id: first.id }], next_page_token: pageToken } },
  });
  const nextPage = { ...firstPage, page_token: pageToken };
  blockListing = true;
  expect(await read(nextPage)).toMatchObject({ httpStatus: 503, body: { error: { metadata: {
    code: "gmail_upstream_error", stage: "list_next_page", cause: "network_failed",
  } } } });
  blockListing = false;
  google.failing.set(last.id, 502);
  const failedId = randomUUID();
  const failed = await read(nextPage, failedId);
  expect(failed).toMatchObject({ httpStatus: 503, body: { error: {
    code: "operation_temporarily_unavailable", retryable: true, metadata: {
      code: "gmail_upstream_error", stage: "fetch_message", cause: "upstream_http", upstream_status: 502,
    },
  } } });
  expect(failed.body).not.toHaveProperty("data");
  const events = (await db.pool.query(`SELECT error_message, metadata_json FROM run_events
    WHERE run_id=$1 AND event_type='action_completed' AND metadata_json->>'tool_call_id'=$2`, [turn.id, failedId])).rows;
  expect(events).toHaveLength(1);
  expect(events[0].error_message).toContain("fetch message, gmail_upstream_error, upstream http, Google HTTP 502");
  for (const privateValue of [query, pageToken, middle.id, last.id, BODY_MARK, "owner@gmail.example"]) {
    expect(JSON.stringify([failed.body, events])).not.toContain(privateValue);
  }
  expect((await sharedReads()).map(row => row.item_count)).toEqual([1]);
  google.failing.delete(last.id);
  expect(await read(nextPage)).toMatchObject({ httpStatus: 200, body: { data: {
    items: [{ id: middle.id }, { id: last.id }], next_page_token: null,
  } } });
  expect((await sharedReads()).map(row => row.item_count)).toEqual([1, 2]);
  rateLimited = true;
  expect(await read(nextPage)).toMatchObject({ httpStatus: 429, body: { error: { metadata: {
    code: "gmail_rate_limited", stage: "list_next_page", upstream_status: 429, retry_at: expect.any(String),
  } } } });
  expect((await sharedReads()).map(row => row.item_count)).toEqual([1, 2]);
});

it("single shared mailbox: a Project-wide share comes before an individual grant, and the member's own mailbox is never read as a shared one", async () => {
  const { ownerRun, grant } = await shareWithProject();
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  const individual = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  as(owner);
  expect((await accept(String(individual.modelResult.proposal_id))).statusCode).toBe(200);
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });

  // The member connects a mailbox of their own and shares it with the Project too.
  as(peer);
  Object.assign(google, { nextSub: "2002", profileEmail: "peer@gmail.example" });
  await connect();
  const peerSession = await privateSession(peer);
  const peerTurn = await laterMemberTurn(ownerRun, peer, peerSession, ["source.gmail.delegation.propose"]);
  const card = await proposeGmailDelegation(db.pool, peerTurn.id, space, { project_wide: true }, randomUUID());
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  as(owner);

  const turn = await conversationTurn(ownerRun, peer, peerSession);
  expect(turn.offered).toEqual(expect.arrayContaining([READ_TOOL, MAIL_TOOL]));
  // Named, the member's own mailbox is refused as such; unnamed, the one mailbox shared by someone else is read.
  const own = await toolCall(await loadRunRow(turn.id), READ_TOOL, { mailbox_email: "peer@gmail.example", query: "application" }) as OperationToolResponse;
  expect(own.httpStatus).toBe(409);
  expect(refusalCode(own)).toBe("gmail_delegation_own_mailbox");
  const before = google.calls.length;
  const read = await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse;
  expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
  expect(read.body).toMatchObject({ data: { mailbox_email: "owner@gmail.example" } });
  // Under the Project-wide grant: no individual scope added, and its reads may become Project facts.
  const list = google.calls.slice(before).map((call) => new URL(call.url)).find((url) => url.pathname.endsWith("/messages"));
  expect(list?.searchParams.get("q")).toBe("application -in:drafts -in:chats -in:spam -in:trash");
  expect(await sharedReads()).toEqual([{ actor_user_id: peer, delegation_id: grant.delegation_id, item_count: 1 }]);
  const writes = await applicationWritesFromMail(turn.id);
  expect(writes.submitted?.httpStatus, JSON.stringify(writes.submitted?.body)).toBe(200);

  // The mailbox owner's turn: their own share does not count, so the member's mailbox is the one shared mailbox.
  const ownerTurn = await conversationTurn(ownerRun, owner, await privateSession(owner));
  expect(ownerTurn.offered).toEqual(expect.arrayContaining([READ_TOOL, MAIL_TOOL]));
  const ownerRead = await toolCall(await loadRunRow(ownerTurn.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse;
  expect(ownerRead.httpStatus, JSON.stringify(ownerRead.body)).toBe(200);
  expect(ownerRead.body).toMatchObject({ data: { mailbox_email: "peer@gmail.example" } });
});

it("single shared mailbox: no share, an ended share, another Project, an outside audience, an Agent handoff and a background turn each get their own answer and write nothing", async () => {
  const connectionId = await connect();
  const { run: ownerRun, agent } = await ownerConversation();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const nothingWritten = async () => {
    expect(await sharedReads()).toEqual([]);
    expect(await applicationCount()).toBe(0);
  };

  // No share: not offered; the gateway refuses the name; the owner's list is no answer for the member.
  const none = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(none.offered).not.toContain(READ_TOOL);
  expect((await toolCall(await loadRunRow(none.id), READ_TOOL, { query: "application" }) as OperationToolResponse).httpStatus).toBe(403);
  expect(await toolCall(await loadRunRow(none.id), LIST_TOOL, {})).toMatchObject({ ok: false, error: "gmail_delegation_no_owned_mailbox" });

  const card = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
  as(owner);
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  const [grant] = await listGmailDelegations(db.pool, { spaceId: space, userId: owner });

  // A background turn and an Agent handoff are never offered the read, whatever the share.
  expect((await conversationTurn(ownerRun, peer, await privateSession(peer), { trigger: "automation" })).offered).not.toContain(READ_TOOL);
  const { buildRunToolGrants } = await import("../src/modules/systemActions/runToolGrants.js");
  const { conversationToolGrantInput } = await import("../src/modules/systemActions/scenarioToolAllowance.js");
  const handoff = conversationToolGrantInput({ project_id: project, delegated: true });
  expect(handoff.scenario_tool_allowance).toContain(READ_TOOL);
  expect((await buildRunToolGrants(handoff.capabilities_json, { allowed_tools: handoff.scenario_tool_allowance }, { db: db.pool, spaceId: space, userId: peer, config,
    scenario: { origin: "delegated", instructingUserId: peer, audience: [peer] }, sessionId: await privateSession(peer) })).map((g) => g.action_id)).not.toContain(READ_TOOL);
  // A turn that becomes an Agent's handoff after it was offered the read is refused as such, not as a missing share.
  const handed = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(handed.offered).toContain(READ_TOOL);
  await db.pool.query(`UPDATE runs SET instructed_by_agent_id=$2 WHERE id=$1`, [handed.id, agent]);
  const handedRead = await toolCall(await loadRunRow(handed.id), READ_TOOL, { query: "application" }) as OperationToolResponse;
  expect(refusalCode(handedRead)).toBe("gmail_delegation_direct_turn_required");
  expect((handedRead.body as { error: { message: string } }).error.message).toContain("does not indicate that the Project share is missing");
  await nothingWritten();

  // Another Project: the share is this Project's alone.
  const other = randomUUID();
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) SELECT $1,space_id,owner_user_id,'Other',status,now(),now() FROM projects WHERE id=$2`, [other, project]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, other, peer]);
  expect((await buildRunToolGrants([READ_TOOL], { allowed_tools: [READ_TOOL] }, { db: db.pool, spaceId: space, userId: peer, config,
    scenario: { origin: "manual", instructingUserId: peer, audience: [peer] }, sessionId: await privateSession(peer, other) })).map((g) => g.action_id)).not.toContain(READ_TOOL);

  // An audience outside the Project: offered (the share exists), refused for the audience before any Gmail send.
  const outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: outsider });
  const room = await roomConversation([owner, peer, outsider]);
  const roomTurn = await memberTurn(ownerRun, peer, room.session, [READ_TOOL]);
  expect(roomTurn.offered).toContain(READ_TOOL);
  const before = google.calls.length;
  const outside = await toolCall(await loadRunRow(roomTurn.id), READ_TOOL, { query: "application" }) as OperationToolResponse;
  expect(refusalCode(outside)).toBe("gmail_delegation_audience_outside_project");
  expect(google.calls.length).toBe(before);
  await nothingWritten();

  // Revoked after the offer, before the member ever read under it: no evidence the share reached them, so it is
  // answered as no share (never revealing that one existed), and nothing is written.
  const ended = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(ended.offered).toContain(READ_TOOL);
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant!.delegation_id);
  const revoked = await toolCall(await loadRunRow(ended.id), READ_TOOL, { query: "application" }) as OperationToolResponse;
  expect(revoked.httpStatus).toBe(409);
  expect(refusalCode(revoked)).toBe("gmail_delegation_unavailable");
  expect(JSON.stringify(revoked.body)).not.toMatch(/owner@gmail\.example|BODY-MARK|ended/);
  expect((await conversationTurn(ownerRun, peer, await privateSession(peer))).offered).not.toContain(READ_TOOL);
  await nothingWritten();

  // Ended by the owner turning Agent reads off after a new share the member read under: named as ended. The member's own Project writes do not depend on it.
  const again = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
  expect((await accept(String(again.modelResult.proposal_id))).statusCode).toBe(200);
  const readFirst = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect((await toolCall(await loadRunRow(readFirst.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  const off = await toolCall(await loadRunRow(readFirst.id), READ_TOOL, { query: "application" }) as OperationToolResponse;
  expect(refusalCode(off)).toBe("gmail_delegation_ended");
  expect((await applicationWritesFromMail(readFirst.id)).created).toMatchObject(written);
  expect(await applicationCount()).toBe(1);
});

/** The member's read of two messages, with `between` run after the first message send; nothing may be delivered. */
async function interruptedRead(turnId: string, between: () => Promise<void>) {
  deliver({ subject: `${SUBJECT_MARK} Interview one`, body: `${BODY_MARK} first interview` });
  deliver({ subject: `${SUBJECT_MARK} Interview two`, body: `${BODY_MARK} second interview` });
  let messageSends = 0;
  beforeGoogle = async (url) => {
    if (!/\/messages\/[0-9a-f]+$/.test(new URL(url).pathname)) return;
    if (++messageSends === 1) await between();
  };
  try {
    const read = await toolCall(await loadRunRow(turnId), READ_TOOL, { query: "interview", max_messages: 2 }) as OperationToolResponse;
    expect(read.httpStatus, JSON.stringify(read.body)).toBe(409);
    expect(JSON.stringify(read.body)).not.toMatch(/BODY-MARK|owner@gmail\.example/);
    expect(messageSends).toBe(1);
    expect(await sharedReads()).toEqual([]);
    expect(((await loadRunRow(turnId)).context_taint_json as { plugin_reads?: unknown[] } | null)?.plugin_reads ?? []).toEqual([]);
    return { code: refusalCode(read), message: (read.body as { error: { message: string } }).error.message };
  } finally { beforeGoogle = null; }
}

it("single shared mailbox: the owner turning Agent reads off mid-read is named as such, not as a missing or changed share, and delivers nothing", async () => {
  const { connectionId, ownerRun } = await shareWithProject();
  const turn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(turn.offered).toContain(READ_TOOL);
  const stopped = await interruptedRead(turn.id, async () => {
    as(owner);
    await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  });
  expect(stopped.code).toBe("gmail_agent_read_unavailable");
  expect(stopped.message).toContain("turned off Agent reads");
  expect(stopped.message).not.toBe("gmail agent read unavailable");
});

it("single shared mailbox: a Project-wide share added over the member's individual grant mid-read is a changed selection, not an ended share; the next read uses the Project-wide one", async () => {
  await connect();
  const { run: ownerRun } = await ownerConversation();
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  const individual = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  as(owner);
  expect((await accept(String(individual.modelResult.proposal_id))).statusCode).toBe(200);
  const [grant] = await listGmailDelegations(db.pool, { spaceId: space, userId: owner });
  const turn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(turn.offered).toContain(READ_TOOL);

  const stopped = await interruptedRead(turn.id, async () => {
    const card = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
    expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  });
  expect(stopped.code).toBe("gmail_delegation_selection_changed");
  expect(stopped.message).not.toMatch(/ended/);
  // The individual grant is still live beside the new Project-wide share; reading again uses the Project-wide one.
  const shares = await listGmailDelegations(db.pool, { spaceId: space, userId: owner });
  expect(shares.find((row) => row.delegation_id === grant!.delegation_id)?.status).toBe("active");
  const wide = shares.find((row) => row.grantee_user_id === null)!;
  const again = await toolCall(await loadRunRow(turn.id), READ_TOOL, { query: "interview", max_messages: 2 }) as OperationToolResponse;
  expect(again.httpStatus, JSON.stringify(again.body)).toBe(200);
  expect(await sharedReads()).toEqual([{ actor_user_id: peer, delegation_id: wide.delegation_id, item_count: 2 }]);
});

it("single shared mailbox: an ended share is named only to a current member it covered (a read under it, or an individual grant); one who joined after it ended is told no share applies", async () => {
  const { ownerRun, grant } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  // The member reads under the Project-wide share, then the owner revokes it.
  const first = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect((await toolCall(await loadRunRow(first.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant.delegation_id);

  // The member shares their own mailbox with current and future Project members, so a newcomer is offered the delegated read.
  as(peer);
  Object.assign(google, { nextSub: "2002", profileEmail: "peer@gmail.example" });
  await connect();
  const peerSession = await privateSession(peer);
  const peerTurn = await laterMemberTurn(ownerRun, peer, peerSession, ["source.gmail.delegation.propose"]);
  const card = await proposeGmailDelegation(db.pool, peerTurn.id, space, { project_wide: true, include_future_members: true }, randomUUID());
  expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  as(owner);

  // A newcomer joins after the owner's share ended: naming that mailbox reveals nothing about it.
  const late = randomUUID();
  await seedSpaceMember(db.pool, { space, user: late });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, late]);
  const lateTurn = await conversationTurn(ownerRun, late, await privateSession(late));
  expect(lateTurn.offered).toContain(READ_TOOL);
  const named = { mailbox_email: "owner@gmail.example", query: "application" };
  const newcomer = await toolCall(await loadRunRow(lateTurn.id), READ_TOOL, named) as OperationToolResponse;
  expect(newcomer.httpStatus).toBe(409);
  expect(refusalCode(newcomer)).toBe("gmail_delegation_unavailable");
  expect(JSON.stringify(newcomer.body)).not.toMatch(/owner@gmail\.example|ended/);

  // The member who read under it is told, in the turn that was offered it, that it ended.
  expect(refusalCode(await toolCall(await loadRunRow(first.id), READ_TOOL, named) as OperationToolResponse)).toBe("gmail_delegation_ended");

  // An individual grant naming the newcomer is evidence on its own, without any read.
  await db.pool.query(`UPDATE users SET display_name='Late Member' WHERE id=$1`, [late]);
  const individual = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "late member", query_scope: "label:applications" }, randomUUID());
  expect((await accept(String(individual.modelResult.proposal_id))).statusCode).toBe(200);
  const namedGrant = (await listGmailDelegations(db.pool, { spaceId: space, userId: owner })).find((row) => row.grantee_user_id === late && row.status === "active")!;
  await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, namedGrant.delegation_id);
  expect(refusalCode(await toolCall(await loadRunRow(lateTurn.id), READ_TOOL, named) as OperationToolResponse)).toBe("gmail_delegation_ended");
});

/**
 * The member's read of one message through the Agent tool gateway, with `afterLastSend` committed once Gmail is
 * asked for that last message (its send already admitted) and before the release: nothing may be delivered, and
 * the release writes no read audit, Agent read log, use count or read provenance.
 */
async function readStoppedAtRelease(turnId: string, afterLastSend: () => Promise<void>) {
  deliver({ subject: `${SUBJECT_MARK} Interview`, body: `${BODY_MARK} the only interview` });
  const written = async () => (await db.pool.query(
    `SELECT (SELECT count(*)::int FROM gmail_read_audit_events) AS audits, (SELECT count(*)::int FROM agent_data_read_logs WHERE run_id=$1) AS reads,
            (SELECT coalesce(sum(read_count),0)::int FROM gmail_read_delegations) AS uses`, [turnId])).rows[0];
  const before = await written();
  let messageSends = 0;
  beforeGoogle = async (url) => {
    if (!/\/messages\/[0-9a-f]+$/.test(new URL(url).pathname)) return;
    messageSends += 1;
    beforeGoogle = null;
    await afterLastSend();
  };
  try {
    const read = await toolCall(await loadRunRow(turnId), READ_TOOL, { query: "interview", max_messages: 1 }) as OperationToolResponse;
    expect(read.httpStatus, JSON.stringify(read.body)).toBe(409);
    expect(JSON.stringify(read.body)).not.toMatch(/BODY-MARK|SUBJECT-MARK|owner@gmail\.example/);
    expect(messageSends).toBe(1);
    expect(await written()).toEqual(before);
    expect(((await loadRunRow(turnId)).context_taint_json as { plugin_reads?: unknown[] } | null)?.plugin_reads ?? []).toEqual([]);
    return { code: refusalCode(read), message: (read.body as { error: { message: string } }).error.message };
  } finally { beforeGoogle = null; }
}

it("single shared mailbox: Agent reads turned off, the share revoked, or another share chosen after the last message's send keep their own refusal at release; nothing is delivered, audited or recorded", async () => {
  const { connectionId, ownerRun, grant } = await shareWithProject();
  as(owner);

  // Revoked with no other share of the mailbox: ended for this member, whose read was admitted under it.
  const revokedTurn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(revokedTurn.offered).toContain(READ_TOOL);
  const revoked = await readStoppedAtRelease(revokedTurn.id, async () => {
    await revokeGmailDelegation(db.pool, { spaceId: space, userId: owner }, grant.delegation_id);
  });
  expect(revoked.code).toBe("gmail_delegation_ended");

  // Another share of the same mailbox chosen since (a Project-wide share over the member's individual grant): a
  // share is still in place, so it is a changed selection, and reading again reads under the Project-wide share.
  await db.pool.query(`UPDATE users SET display_name='Lin Peer' WHERE id=$1`, [peer]);
  const individual = await proposeGmailDelegation(db.pool, ownerRun, space, { member: "lin peer", query_scope: "label:applications" }, randomUUID());
  expect((await accept(String(individual.modelResult.proposal_id))).statusCode).toBe(200);
  const switchedTurn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect(switchedTurn.offered).toContain(READ_TOOL);
  const switched = await readStoppedAtRelease(switchedTurn.id, async () => {
    const card = await proposeGmailDelegation(db.pool, ownerRun, space, { project_wide: true }, randomUUID());
    expect((await accept(String(card.modelResult.proposal_id))).statusCode).toBe(200);
  });
  expect(switched.code).toBe("gmail_delegation_selection_changed");
  expect(switched.message).not.toMatch(/ended/);
  const wide = (await listGmailDelegations(db.pool, { spaceId: space, userId: owner })).find((row) => row.grantee_user_id === null && row.status === "active")!;
  const again = await toolCall(await loadRunRow(switchedTurn.id), READ_TOOL, { query: "interview", max_messages: 1 }) as OperationToolResponse;
  expect(again.httpStatus, JSON.stringify(again.body)).toBe(200);
  expect(await sharedReads()).toEqual([{ actor_user_id: peer, delegation_id: wide.delegation_id, item_count: 1 }]);

  // Agent reads turned off by the owner: named as such, as at a send.
  const offTurn = await conversationTurn(ownerRun, peer, await privateSession(peer));
  const off = await readStoppedAtRelease(offTurn.id, async () => {
    as(owner);
    await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  });
  expect(off.code).toBe("gmail_agent_read_unavailable");
  expect(off.message).toContain("turned off Agent reads");
});

it("single shared mailbox: after a reconnect moves the mailbox to another address, a member the old share covered who names that address is told no share applies; the new address is never confirmed", async () => {
  const { connectionId, ownerRun, grant } = await shareWithProject();
  deliver({ subject: `${SUBJECT_MARK} Application received`, body: BODY_MARK });
  const first = await conversationTurn(ownerRun, peer, await privateSession(peer));
  expect((await toolCall(await loadRunRow(first.id), READ_TOOL, { query: "application", max_messages: 1 }) as OperationToolResponse).httpStatus).toBe(200);

  // The owner reconnects the same Google account, which now answers with another address: the connection row is
  // kept with a new generation and address, and the share ends.
  as(owner);
  google.profileEmail = "renamed@gmail.example";
  const start = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/oauth/start", payload: { reconnect_connection_id: connectionId } });
  const state = new URL(start.json().authorize_url).searchParams.get("state")!;
  const callback = await app.inject({ method: "GET", url: `/api/v1/sources/gmail/oauth/callback?${new URLSearchParams({ state, code: `4/c-${randomUUID()}` })}` });
  expect(new URL(String(callback.headers.location)).searchParams.get("gmail")).toBe("connected");
  expect((await db.pool.query(`SELECT id,mailbox_email FROM gmail_connections WHERE space_id=$1`, [space])).rows).toEqual([{ id: connectionId, mailbox_email: "renamed@gmail.example" }]);
  expect((await db.pool.query(`SELECT status FROM gmail_read_delegations WHERE id=$1`, [grant.delegation_id])).rows[0].status).toBe("revoked");

  // Naming the new address: no record shows it was ever shared with the member, so no share applies.
  const guessed = await toolCall(await loadRunRow(first.id), READ_TOOL, { mailbox_email: "renamed@gmail.example", query: "application" }) as OperationToolResponse;
  expect(guessed.httpStatus).toBe(409);
  expect(refusalCode(guessed)).toBe("gmail_delegation_unavailable");
  expect(JSON.stringify(guessed.body)).not.toMatch(/renamed@gmail|owner@gmail\.example|ended/);
  // Naming the old address the share covered: the mailbox no longer has it, so nothing ties it to an ended share either.
  const old = await toolCall(await loadRunRow(first.id), READ_TOOL, { mailbox_email: "owner@gmail.example", query: "application" }) as OperationToolResponse;
  expect(refusalCode(old)).toBe("gmail_delegation_unavailable");
  // Without an address, the member's own read under the share is the evidence: ended, naming no address.
  const unnamed = await toolCall(await loadRunRow(first.id), READ_TOOL, { query: "application" }) as OperationToolResponse;
  expect(refusalCode(unnamed)).toBe("gmail_delegation_ended");
  expect(JSON.stringify(unnamed.body)).not.toMatch(/renamed@gmail|owner@gmail\.example|BODY-MARK/);
  expect(await sharedReads()).toEqual([{ actor_user_id: peer, delegation_id: grant.delegation_id, item_count: 1 }]);
});

it("ADR 0035 §2: a live digest is reused only for this conversation, time, time zone and configuration; otherwise the one card changes it in place, keeping its history", async () => {
  await connect();
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const setup = (run: string, input: Record<string, unknown>) => proposeGmailSetup(db.pool, config, run, space, input as never, randomUUID());
  const card = async (result: Awaited<ReturnType<typeof setup>>) => (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [result.modelResult.proposal_id])).rows[0];
  const digestGrants = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE plugin_id='core:gmail_digest' AND status='active'`)).rows[0].n as number;
  const berlin = { daily_digest: { local_time: "08:00", time_zone: "Europe/Berlin" } };
  const first = await setup(privateRun, berlin);
  expect(first.modelResult, JSON.stringify(first)).toMatchObject({ ok: true, reused: [] });
  expect((await accept(String(first.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE kind='daily' AND status='active'`)).rows[0];
  // Its history: an earlier delivered window.
  await db.pool.query(`INSERT INTO gmail_digest_deliveries (id,digest_id,space_id,owner_user_id,window_start,window_end,gap_before,message_ids,run_id,status,message_count,read_complete,created_at,finished_at)
    VALUES ($1,$2,$3,$4,now()-interval '2 days',now()-interval '1 day',false,NULL,NULL,'delivered',3,true,now()-interval '1 day',now()-interval '1 day')`, [randomUUID(), digest.id, space, owner]);

  // Exactly what is allowed: reused, no card.
  expect((await setup(privateRun, berlin)).modelResult).toMatchObject({ ok: true, already_allowed: ["daily_digest"] });

  // Another time and time zone: not "already allowed" — a card that says what the digest is now and changes it in place.
  const shanghai = { daily_digest: { local_time: "09:00", time_zone: "Asia/Shanghai" } };
  const retimed = await setup(privateRun, shanghai);
  expect(retimed.modelResult, JSON.stringify(retimed)).toMatchObject({ ok: true, reused: [] });
  const retimedCard = await card(retimed);
  expect(retimedCard.payload_json.parts).toEqual([expect.objectContaining({ kind: "daily", local_time: "09:00", time_zone: "Asia/Shanghai", replaces_digest_id: digest.id })]);
  expect(retimedCard.summary).toContain("Changes one existing scheduled digest (now at 08:00 (Europe/Berlin)) in place, keeping its history");
  expect((await accept(retimedCard.id)).statusCode).toBe(200);
  const retimedRow = (await db.pool.query(`SELECT * FROM gmail_digests WHERE kind='daily' AND status<>'ended'`)).rows;
  expect(retimedRow).toHaveLength(1);
  expect(retimedRow[0]).toMatchObject({ id: digest.id, local_time: "09:00", time_zone: "Asia/Shanghai", status: "active", session_id: privateSession, proposal_id: retimedCard.id });
  expect((await db.pool.query(`SELECT status FROM plugin_data_grants WHERE id=$1`, [digest.grant_id])).rows[0].status).toBe("revoked");
  expect(await digestGrants()).toBe(1);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [digest.id])).rows[0].n).toBe(1);
  expect((await setup(privateRun, shanghai)).modelResult).toMatchObject({ ok: true, already_allowed: ["daily_digest"] });

  // Asked for in a Room: delivered elsewhere today, so the card moves the same digest there.
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const moved = await setup(room.run, shanghai);
  expect(moved.modelResult, JSON.stringify(moved)).toMatchObject({ ok: true, reused: [] });
  const movedCard = await card(moved);
  expect(movedCard.payload_json.parts).toEqual([expect.objectContaining({ replaces_digest_id: digest.id, session_id: room.session })]);
  expect(movedCard.summary).toContain("delivered in another conversation");
  expect((await accept(movedCard.id)).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT id,session_id,status FROM gmail_digests WHERE kind='daily' AND status<>'ended'`)).rows).toEqual([{ id: digest.id, session_id: room.session, status: "active" }]);
  expect(await digestGrants()).toBe(1);

  // The Room's model changed since its card: not reused, the card names the change; and once the digest ends, that
  // card no longer changes anything.
  await db.pool.query(`UPDATE session_conversation_backends SET session_config_json=$2::jsonb WHERE session_id=$1`,
    [room.session, JSON.stringify([{ id: "model", type: "select", value: "synthetic-model-b", category: "model" }])]);
  const reconfigured = await setup(room.run, shanghai);
  expect(reconfigured.modelResult, JSON.stringify(reconfigured)).toMatchObject({ ok: true, reused: [] });
  const reconfiguredCard = await card(reconfigured);
  expect(reconfiguredCard.summary).toContain("now on another Agent runtime, Provider, model or session options");
  await ok(action("source.gmail.digest.end", { digest_id: digest.id }));
  const stale = await accept(reconfiguredCard.id);
  expect(stale.statusCode, stale.body).toBe(409);
  expect(stale.body).toContain("gmail_digest_changed");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE status<>'ended'`)).rows[0].n).toBe(0);
});

it("ADR 0033 §2: what the Project may keep from the mail is its own part of the card, asked once, and opens no mail to anybody", async () => {
  await connect();
  const { run } = await ownerConversation();
  const setup = (input: Record<string, unknown>) => proposeGmailSetup(db.pool, config, run, space, input as never, randomUUID());
  const drafted = await setup({ share_results: true });
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true, reused: [] });
  const card = (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(card.payload_json).toMatchObject({ project_results: true, parts: [] });
  as(peer);
  expect((await accept(card.id)).statusCode).toBe(404);
  as(owner);
  expect((await accept(card.id)).statusCode).toBe(200);
  const purposes = async () => (await db.pool.query(`SELECT purpose FROM plugin_data_grants WHERE status='active' AND plugin_id='core:gmail' ORDER BY purpose`)).rows.map(row => row.purpose);
  expect(await purposes()).toEqual(["on_demand_read", "project_results"]);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_read_delegations WHERE status='active'`)).rows[0].n).toBe(0);
  expect((await setup({ read: true, share_results: true })).modelResult).toMatchObject({ ok: true, already_allowed: ["read", "share_results"] });
  expect(await purposes()).toEqual(["on_demand_read", "project_results"]);
});

it("ADR 0035 §2: two cards changing one digest in place are bound to the version they were drafted against: accepted out of order, the older never overwrites the newer", async () => {
  await connect();
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const setup = (run: string, input: Record<string, unknown>) => proposeGmailSetup(db.pool, config, run, space, input as never, randomUUID());
  const card = async (result: Awaited<ReturnType<typeof setup>>) => (await db.pool.query(`SELECT * FROM proposals WHERE id=$1`, [result.modelResult.proposal_id])).rows[0];
  const live = async () => (await db.pool.query(`SELECT id,proposal_id,session_id,local_time,time_zone,status FROM gmail_digests WHERE kind='daily' AND status<>'ended'`)).rows;
  const first = await setup(privateRun, { daily_digest: { local_time: "08:00", time_zone: "Europe/Berlin" } });
  expect((await accept(String(first.modelResult.proposal_id))).statusCode).toBe(200);
  const [digest] = await live();

  // Card A (here, 09:00 Shanghai) and card B (in a Room, 10:00 Tokyo) are both drafted against the digest as first confirmed.
  const a = await card(await setup(privateRun, { daily_digest: { local_time: "09:00", time_zone: "Asia/Shanghai" } }));
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const b = await card(await setup(room.run, { daily_digest: { local_time: "10:00", time_zone: "Asia/Tokyo" } }));
  for (const drafted of [a, b]) expect(drafted.payload_json.parts).toEqual([expect.objectContaining({ replaces_digest_id: digest.id, replaces_proposal_id: digest.proposal_id, replaces_local_time: "08:00" })]);

  // B is accepted first; A, accepted after, describes a digest that no longer exists and changes nothing.
  expect((await accept(b.id)).statusCode).toBe(200);
  const stale = await accept(a.id);
  expect(stale.statusCode, stale.body).toBe(409);
  expect(stale.body).toContain("gmail_digest_changed");
  expect(await live()).toEqual([{ id: digest.id, proposal_id: b.id, session_id: room.session, local_time: "10:00", time_zone: "Asia/Tokyo", status: "active" }]);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE plugin_id='core:gmail_digest' AND status='active'`)).rows[0].n).toBe(1);

  // A card drafted against B's digest is also refused once the owner changed its time themselves (no new card).
  const c = await card(await setup(privateRun, { daily_digest: { local_time: "07:00", time_zone: "Europe/Berlin" } }));
  expect(c.payload_json.parts).toEqual([expect.objectContaining({ replaces_proposal_id: b.id, replaces_local_time: "10:00" })]);
  await ok(action("source.gmail.digest.set_time", { digest_id: digest.id, local_time: "11:30" }));
  const retimed = await accept(c.id);
  expect(retimed.statusCode, retimed.body).toBe(409);
  expect(retimed.body).toContain("gmail_digest_changed");
  expect(await live()).toEqual([expect.objectContaining({ proposal_id: b.id, session_id: room.session, local_time: "11:30", time_zone: "Asia/Tokyo" })]);

  // A card that carries the digest id without the version it was drafted against is never accepted.
  const d = await card(await setup(privateRun, { daily_digest: { local_time: "06:00", time_zone: "Europe/Berlin" } }));
  const parts = (d.payload_json.parts as Record<string, unknown>[]).map(({ replaces_proposal_id: _drop, ...part }) => part);
  await db.pool.query(`UPDATE proposals SET payload_json=jsonb_set(payload_json,'{parts}',$2::jsonb) WHERE id=$1`, [d.id, JSON.stringify(parts)]);
  expect((await accept(d.id)).statusCode).toBeGreaterThanOrEqual(400);
  expect(await live()).toEqual([expect.objectContaining({ proposal_id: b.id, local_time: "11:30" })]);
});

it("ADR 0035 §1: a result waiting from a failed delivery is posted only to the conversation and card it was recorded under; re-carded to another Room it is deleted, never carried there", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession, hostId } = await ownerConversation();
  const first = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, first.run, space, { effects: ["interview", "rejected"] }, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digestId = (await db.pool.query(`SELECT id FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0].id as string;
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  const mit = await application("MIT", "SM in EECS");
  const notices = async (session: string) => (await db.pool.query(`SELECT content FROM messages WHERE session_id=$1 AND role='system' ORDER BY created_at`, [session])).rows;
  const kept = async () => (await db.pool.query(`SELECT application_id,notice_session_id,rule_version,posted_delivery_id FROM gmail_application_shared_results WHERE digest_id=$1 ORDER BY recorded_at,id`, [digestId])).rows;
  const delivery = async () => {
    const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digestId])).rows[0];
    await db.pool.query(`UPDATE gmail_digests SET next_run_at=NULL,retry_not_before=NULL WHERE id=$1`, [digestId]);
    expect(await startGmailDigestDelivery(db.pool, config, digestId)).toBe("started");
    const row = (await db.pool.query(`SELECT id,run_id FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digestId])).rows[0];
    const { loadRun, call } = await launch(privateRun, row.run_id, hostId);
    expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
    const apply = async (applicationId: string, message: Mail) => expect((await call("plugin.phd_application.mail_fact.apply", {
      project_id: project, application_id: applicationId, expected_revision: (await appRow(applicationId)).revision,
      source: { kind: "gmail", message_id: message.id, received_at: iso(message.at) }, effect: { kind: "status", status: "interview" } })).httpStatus).toBe(200);
    const settle = async (status: "succeeded" | "failed") => {
      await db.pool.query(`UPDATE runs SET status=$2 WHERE id=$1`, [row.run_id, status]);
      const settled = await settleGmailDigestRun(db.pool, config, await loadRun(), status === "succeeded" ? "Checked the new mail." : null, (tx, content) =>
        new PgSessionRepository(tx).addAssistantMessageForRun(space, owner, digest.session_id, row.run_id, { content }));
      const ended = await loadRun();
      expect((await recordHostThreadOutcome(config, ended.host_task_thread_id!, ended, status === "succeeded")).claim).toBe("released");
      if (status === "succeeded") await db.pool.query(`INSERT INTO run_events (id,space_id,run_id,event_index,event_type,status,created_at)
        VALUES ($1,$2,$3::varchar,(SELECT COALESCE(max(event_index),0)+1 FROM run_events WHERE run_id=$3::varchar),'chat_completed','succeeded',now())`, [randomUUID(), space, row.run_id]);
      return settled;
    };
    return { id: row.id as string, apply, settle };
  };

  // Recorded for the first Room under its card, then the delivery fails: the result waits, bound to both.
  const [m1, m2] = await newMail(connectionId, digestId, 2);
  const a = await delivery();
  await a.apply(eth, m1!);
  await a.settle("failed");
  expect(await kept()).toEqual([{ application_id: eth, notice_session_id: first.session, rule_version: drafted.modelResult.proposal_id, posted_delivery_id: null }]);

  // The owner re-cards the automation to post into another Room (its readers are not the first Room's).
  const third = randomUUID();
  await seedSpaceMember(db.pool, { space, user: third });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, third]);
  const second = await ownerRoomTurn(privateRun, privateSession, [owner, third]);
  const moved = await proposeGmailApplicationUpdates(db.pool, config, second.run, space, { effects: ["interview", "rejected"] }, randomUUID());
  expect(moved.modelResult, JSON.stringify(moved)).toMatchObject({ ok: true });
  expect((await accept(String(moved.modelResult.proposal_id))).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT id,notice_session_id,proposal_id FROM gmail_digests WHERE kind='application' AND status<>'ended'`)).rows)
    .toEqual([{ id: digestId, notice_session_id: second.session, proposal_id: moved.modelResult.proposal_id }]);

  // The next successful delivery posts only what it recorded under the new card into the new Room; the first Room's
  // waiting result is deleted unposted and appears in neither conversation.
  const b = await delivery();
  await b.apply(mit, m2!);
  expect(await b.settle("succeeded")).not.toBeNull();
  const posted = await notices(second.session);
  expect(posted).toHaveLength(1);
  expect(posted[0].content).toContain("MIT · SM in EECS: status interview");
  expect(posted[0].content).not.toContain("ETH");
  expect(await notices(first.session)).toEqual([]);
  expect(await kept()).toEqual([{ application_id: mit, notice_session_id: second.session, rule_version: moved.modelResult.proposal_id, posted_delivery_id: b.id }]);
});

/** A running `manual` turn of `user` in their own private conversation of the Project (any member). */
async function privateMemberTurn(user: string, inProject: string | null = project) {
  const id = randomUUID(), session = randomUUID();
  await seedRun(db.pool, { id, space, owner: user, agent: randomUUID(), version: randomUUID() });
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, user, inProject]);
  await db.pool.query(`UPDATE runs SET status='running',trigger_origin='manual',visibility='private',instructed_by_user_id=$2,owner_user_id=$2,project_id=$3,session_id=$4 WHERE id=$1`,
    [id, user, inProject, session]);
  return id;
}

it("ADR 0034 §8, ADR 0040 §1: Project readers see a member's own rule that posts to the Project; only its owner changes it, wherever it posts", async () => {
  // A read-only member of the Project (added before any Gmail consent exists), a Space member outside it, and another
  // Project the editor `peer` owns.
  const viewer = randomUUID(), outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: viewer });
  await seedSpaceMember(db.pool, { space, user: outsider });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, viewer]);
  const other = String((await new PgProjectRepository(db.pool).create({ spaceId: space, userId: peer }, { name: "Other Project" })).id);
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, {}, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(digest).toMatchObject({ status: "active", notice_session_id: room.session });
  const list = (projectId = project) => app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: projectId }))}` });
  const setStatus = (status: "active" | "paused", projectId = project) => action("source.gmail.application_updates.project_set_status", { project_id: projectId, digest_id: digest.id, status });
  const row = async () => (await db.pool.query(`SELECT status,last_error_code,grant_id,covered_until FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  const grants = async () => (await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE data_owner_user_id=$1`, [owner])).rows[0].n as number;
  const before = { grants: await grants(), grant: (await row()).grant_id };

  // A read-only member sees the status, content-free, and cannot change it.
  as(viewer);
  const seen = await list();
  expect(seen.statusCode, seen.body).toBe(200);
  expect(seen.json().data.automations).toEqual([expect.objectContaining({
    digest_id: digest.id, owner_user_id: owner, mine: false, status: "active", last_run: null, last_error_code: null, can_pause: false, can_resume: false,
    agent_name: digest.runtime_binding.agent_name, model_label: digest.runtime_binding.model_label })]);
  expect(seen.body).not.toContain("owner@gmail.example");
  expect(seen.body).not.toContain("mail.google.com");
  const viewerPause = await setStatus("paused");
  expect(viewerPause.statusCode, viewerPause.body).toBe(409);
  expect(viewerPause.json().error.metadata.code).toBe("gmail_digest_owner_only");
  // Someone outside the Project sees nothing of it.
  as(outsider);
  expect((await list()).statusCode).toBe(404);
  expect((await setStatus("paused")).statusCode).toBe(404);

  // Posting to a Room of the Project does not make it the Project's: an editor who does not own the mailbox sees it
  // (personal, manage refused with its reason) and cannot change it. Its owner pauses and resumes it under the same live consent.
  as(peer);
  expect((await list()).json().data.automations[0]).toMatchObject({ ownership: "personal", waiting_on: null, can_pause: false, can_resume: false, can_stop: false,
    authority: { ownership: "personal", manage: { allowed: false, reason: "personal_owner_only", next_step: "ask_resource_owner" } } });
  const editorPause = await setStatus("paused");
  expect(editorPause.statusCode, editorPause.body).toBe(409);
  expect(editorPause.json().error.metadata.code).toBe("gmail_digest_owner_only");
  as(owner);
  expect((await list()).json().data.automations[0]).toMatchObject({ ownership: "personal", can_pause: true, can_resume: false });
  expect(await ok(setStatus("paused"))).toEqual({ digest_id: digest.id, project_id: project, status: "paused" });
  expect(await row()).toMatchObject({ status: "paused", last_error_code: null });
  expect((await list()).json().data.automations[0]).toMatchObject({ status: "paused", can_pause: false, can_resume: true });
  const pausedAt = new Date((await row()).covered_until).getTime();
  expect(await ok(setStatus("active"))).toEqual({ digest_id: digest.id, project_id: project, status: "active" });
  expect(await row()).toMatchObject({ status: "active", last_error_code: null, grant_id: before.grant });
  expect(new Date((await row()).covered_until).getTime()).toBeGreaterThanOrEqual(pausedAt);
  expect(await grants()).toBe(before.grants);
  // The resumed rule runs its next round on the same card; every reader sees that round's outcome and code, nothing more.
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  await failAndSettle((await runningDelivery(digest.id)).run_id);
  as(viewer);
  const afterFailure = await list();
  expect(afterFailure.json().data.automations[0]).toMatchObject({ status: "active", failure_count: 1, last_error_code: expect.stringMatching(/^gmail_/),
    last_run: { status: "failed", finished_at: expect.any(String), error_code: expect.stringMatching(/^gmail_/) } });
  expect(afterFailure.body).not.toContain("owner@gmail.example");
  as(peer);
  // Never across Projects: the editor's other Project does not reach it.
  expect((await setStatus("paused", other)).statusCode).toBe(404);
  expect((await list(other)).json().data.automations).toEqual([]);

  // A rule paused for a reason resumes only on the owner's new card; pausing it again keeps that reason.
  as(owner);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  expect((await list()).json().data.automations[0]).toMatchObject({ status: "paused", last_error_code: "gmail_digest_run_failed", can_resume: false });
  const blocked = await setStatus("active");
  expect(blocked.statusCode, blocked.body).toBe(409);
  expect(blocked.json().error.metadata.code).toBe("gmail_digest_owner_card_required");
  expect(await ok(setStatus("paused"))).toMatchObject({ status: "paused" });
  expect(await row()).toMatchObject({ status: "paused", last_error_code: "gmail_digest_run_failed" });
  await db.pool.query(`UPDATE gmail_digests SET status='active',last_error_code=NULL WHERE id=$1`, [digest.id]);

  // The same rules in an Agent turn of each member: content-free status, pause and resume, never ending another's rule.
  const peerTurn = await privateMemberTurn(peer), viewerTurn = await privateMemberTurn(viewer);
  const peerListing = await listGmailApplicationUpdates(db.pool, config, peerTurn, space);
  expect(peerListing.modelResult).toMatchObject({ ok: true, automations: [], project_automations: [expect.objectContaining({ digest_id: digest.id, can_pause: false })],
    next_step: expect.stringContaining("Connectors → Gmail → Manage Project access") });
  expect(JSON.stringify(peerListing.modelResult)).not.toContain("owner@gmail.example");
  expect(JSON.stringify(peerListing.modelResult)).not.toContain("mail.google.com");
  expect((await setGmailApplicationUpdatesStatus(db.pool, peerTurn, space, { digest_id: digest.id, status: "ended" }, config)).modelResult).toMatchObject({ ok: false, error: "gmail_digest_owner_only" });
  expect((await setGmailApplicationUpdatesStatus(db.pool, peerTurn, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: false, error: "gmail_digest_owner_only" });
  expect((await listGmailApplicationUpdates(db.pool, config, viewerTurn, space)).modelResult).toMatchObject({ ok: true, project_automations: [expect.objectContaining({ can_pause: false, can_resume: false })] });
  expect((await setGmailApplicationUpdatesStatus(db.pool, viewerTurn, space, { digest_id: digest.id, status: "paused" }, config)).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_owner_only" });
  expect(await row()).toMatchObject({ status: "active", grant_id: before.grant });

  // A private rule stays the owner's: not listed to the Project, not changed by an editor, resumed only on a card.
  await db.pool.query(`UPDATE gmail_digests SET notice_session_id=NULL WHERE id=$1`, [digest.id]);
  expect((await list()).json().data.automations).toEqual([]);
  expect((await setStatus("paused")).statusCode).toBe(404);
  expect((await setGmailApplicationUpdatesStatus(db.pool, peerTurn, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: false, error: "gmail_digest_not_found" });
  const privateListing = (await listGmailApplicationUpdates(db.pool, config, peerTurn, space)).modelResult;
  expect(privateListing).not.toHaveProperty("project_automations");
  expect(privateListing).toMatchObject({ next_step: expect.stringMatching(/^No Gmail application-update automations are visible to you in this Project/) });
  const ownerTurnId = await privateMemberTurn(owner);
  expect((await setGmailApplicationUpdatesStatus(db.pool, ownerTurnId, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true, status: "paused" });
  expect((await setGmailApplicationUpdatesStatus(db.pool, ownerTurnId, space, { digest_id: digest.id, status: "active" }, config)).modelResult).toMatchObject({ ok: false, error: "gmail_digest_owner_card_required" });
  as(owner);
  expect((await action("source.gmail.digest.set_status", { digest_id: digest.id, status: "active" })).statusCode).toBe(409);
  await db.pool.query(`UPDATE gmail_digests SET notice_session_id=$2 WHERE id=$1`, [digest.id, room.session]);

  // Once the owner revokes access, no one sees it, and its owner cannot resume it under the ended consent either.
  await ok(action("source.gmail.connection.disconnect", { connection_id: connectionId }));
  as(peer);
  expect((await list()).json().data.automations).toEqual([]);
  as(owner);
  const revoked = await setStatus("active");
  expect(revoked.statusCode, revoked.body).toBe(409);
  expect(["gmail_digest_consent_ended", "gmail_reauth_required"]).toContain(revoked.json().error.metadata.code);
  expect((await setGmailApplicationUpdatesStatus(db.pool, ownerTurnId, space, { digest_id: digest.id, status: "active" }, config)).modelResult).toMatchObject({ ok: false });
  expect((await row()).status).not.toBe("active");
  expect(await grants()).toBe(before.grants);
  as(owner);
});

it("ADR 0040 §1: a member's own rule posting to the Project is changed in place only by its owner; editors and readers are refused, nothing changes", async () => {
  const viewer = randomUUID(), outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: viewer });
  await seedSpaceMember(db.pool, { space, user: outsider });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, viewer]);
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, {}, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  expect(digest).toMatchObject({ status: "active", notice_session_id: room.session, local_time: null, catch_up_schedule: null });
  // The owner's own schedule card, drafted before the editor's change: outdated by it, never applied over it.
  const ownerCard = await scheduleCard(privateRun, { mode: "daily", local_time: "21:30", time_zone: "Asia/Shanghai" });
  const stored = async () => (await db.pool.query(`SELECT status,local_time,time_zone,catch_up_schedule,catch_up_next_at,schedule_revision,grant_id,proposal_id,agent_id,effects,
      runtime_binding,notice_session_id,session_id,covered_until FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  const mailbox = async () => (await db.pool.query(`SELECT watch_expires_at,watch_checked_at,last_push_at,history_id FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
  const counts = async () => (await db.pool.query(`SELECT (SELECT count(*)::int FROM plugin_data_grants WHERE data_owner_user_id=$1) AS grants,
      (SELECT count(*)::int FROM proposals WHERE owner_user_id=$1) AS cards`, [owner])).rows[0];
  const before = { row: await stored(), mailbox: await mailbox(), counts: await counts() };
  const setSchedule = (fallback_check: Record<string, unknown>) => action("source.gmail.application_updates.project_set_schedule", { project_id: project, digest_id: digest.id, fallback_check });
  const DAILY_0730 = { mode: "daily", local_time: "07:30", time_zone: "Europe/Berlin" };

  // A read-only member, an editor who does not own the mailbox and someone outside the Project cannot change it.
  as(viewer);
  const refused = await setSchedule(DAILY_0730);
  expect(refused.statusCode, refused.body).toBe(409);
  expect(refused.json().error.metadata.code).toBe("gmail_digest_owner_only");
  as(peer);
  const editor = await setSchedule(DAILY_0730);
  expect(editor.statusCode, editor.body).toBe(409);
  expect(editor.json().error.metadata.code).toBe("gmail_digest_owner_only");
  as(outsider);
  expect((await setSchedule(DAILY_0730)).statusCode).toBe(404);
  expect(await stored()).toEqual(before.row);

  // The owner: applied at once, only the check; push, consent, Agent and facts stay, and their older card is outdated.
  as(owner);
  const changed = await setSchedule(DAILY_0730);
  expect(changed.statusCode, changed.body).toBe(200);
  expect(changed.json().data).toEqual({ digest_id: digest.id, project_id: project, status: "active", changed: true, description: expect.stringContaining("07:30") });
  const after = await stored();
  expect(after).toMatchObject({ ...before.row, local_time: "07:30", time_zone: "Europe/Berlin", catch_up_next_at: expect.anything(), schedule_revision: before.row.schedule_revision + 1 });
  expect(new Date(after.catch_up_next_at).getTime()).toBe(nextScheduleSlot({ kind: "calendar", times: ["07:30"], timezone: "Europe/Berlin" } as never, new Date(after.catch_up_next_at.getTime() - 1))!.getTime());
  expect(await mailbox()).toEqual(before.mailbox);
  expect(await counts()).toEqual(before.counts);
  expect((await ok(setSchedule(DAILY_0730)))).toMatchObject({ changed: false });
  expect((await stored()).schedule_revision).toBe(after.schedule_revision);
  expect((await accept(ownerCard)).statusCode).toBe(409);
  expect((await stored()).local_time).toBe("07:30");

  // An editor's or a reader's Agent turn: the schedule tools refuse the same way and change nothing.
  const peerTurn = await privateMemberTurn(peer), viewerTurn = await privateMemberTurn(viewer);
  const scheduleGrants = ["schedule.update", "schedule.set_status", "schedule.run_now"].map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: true }));
  const toolOf = async (runId: string) => {
    const runRow = (await db.pool.query(`UPDATE runs SET permission_snapshot_json=jsonb_set(COALESCE(permission_snapshot_json,'{}'::jsonb),'{tool_grants}',
        COALESCE(permission_snapshot_json->'tool_grants','[]'::jsonb)||$2::jsonb) WHERE id=$1 RETURNING *`, [runId, JSON.stringify(scheduleGrants)])).rows[0];
    return async (name: string, args: object) => await new CliAgentToolTransport(config).call(runRow, { name, id: randomUUID(), arguments: args }) as any;
  };
  for (const turn of [peerTurn, viewerTurn]) {
    const tool = await toolOf(turn);
    const tried = await tool("schedule.update", { category: "gmail_application_update", id: digest.id, schedule: { kind: "interval", every_minutes: 30 } });
    expect(tried.httpStatus, JSON.stringify(tried.body)).toBe(409);
    expect(JSON.stringify(tried.body)).toContain("schedule_not_manager");
    expect(JSON.stringify(tried.body)).not.toContain("owner@gmail.example");
    const paused = await tool("schedule.set_status", { category: "gmail_application_update", id: digest.id, status: "paused" });
    expect(paused.httpStatus, JSON.stringify(paused.body)).toBe(409);
  }
  expect((await stored()).local_time).toBe("07:30");
  expect((await stored()).status).toBe("active");

  // Once the owner revokes access, nobody changes it under the ended consent, its owner included.
  await ok(action("source.gmail.connection.disconnect", { connection_id: connectionId }));
  const ended = await setSchedule({ mode: "frequent" });
  expect(ended.statusCode, ended.body).toBe(409);
  expect(["gmail_digest_consent_ended", "gmail_reauth_required"]).toContain(ended.json().error.metadata.code);
  expect((await stored()).local_time).toBe("07:30");
});

it("requires a per-message decision, retries only missing work, then keeps omissions for review", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["contact"]);
  const target = await application("Test University", "Pharmaceutics");
  const [progress, unrelated, missing] = await newMail(connectionId, digest.id, 3);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const first = await runningDelivery(digest.id);
  const {call,tool} = await launch(run, first.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const apply = () => call("plugin.phd_application.mail_fact.apply", {
    project_id: project, application_id: target, expected_revision: 1,
    source: {kind:"gmail", message_id: progress!.id, received_at: iso(progress!.at)},
    effect: {kind:"contact", direction:"inbound", email:"supervisor@uni.example",
      progress: {topics:["formal_application_requested","proposal_requirements"], proposal_max_pages:2, next_step:"apply"}},
  });
  expect((await apply()).body).toMatchObject({data:{outcome:"recorded"}});
  expect((await apply()).body).toMatchObject({data:{replayed:true}});
  const skip = (message_id: string) => tool("source.gmail.application_updates.flag", {message_id, reason:"no_update"});
  expect(await skip(progress!.id)).toMatchObject({ok:false});
  expect(await skip(unrelated!.id)).toMatchObject({ok:true});
  const report = await settleAs(first.run_id, digest.session_id, "succeeded", "Finished.");
  expect(report?.content).toContain("Queued for retry: 1");
  await releaseThread(first.run_id);
  const events = await db.pool.query("SELECT summary,next_step FROM plugin_phd_application.application_contact_events WHERE project_id=$1",[project]);
  const contacts = await app.inject({ method: "GET", url: `/api/v1/queries/plugin.phd_application.contact.list?input=${encodeURIComponent(JSON.stringify({project_id:project, application_id:target}))}` });
  const contact = contacts.json().data.items[0];
  expect(contact.last_event.next_step).toBe("apply");
  const history = await app.inject({ method: "GET", url: `/api/v1/queries/plugin.phd_application.contact.list_events?input=${encodeURIComponent(JSON.stringify({project_id:project, contact_id:contact.id}))}` });
  expect(history.json().data.items).toMatchObject(events.rows);
  expect(events.rows).toEqual([{summary:"Email received · formal application requested · proposal requirements · research proposal maximum: 2 pages",next_step:"apply"}]);
  expect((await items(digest.id)).map(x=>x.status)).toEqual(["done","done","pending"]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const second = await runningDelivery(digest.id);
  const worker = await launch(run, second.run_id, hostId);
  expect((await worker.call("source.gmail.digest.read", {})).body).toMatchObject({data:{items:[{id:missing!.id}]}});
  await settleAs(second.run_id, digest.session_id, "succeeded", "Checked.");
  const listed = await listGmailApplicationUpdates(db.pool, config, run, space);
  expect(listed.modelResult).toMatchObject({automations:[{recent:[
    {status:"review",result:"incomplete"}, {status:"done",result:"no_update"}, {status:"done",result:"recorded"},
  ]}]});
});

// The upstream messages and page, and the Agent's
// choice of tool arguments, are fixtures. All grants, reads, writes and receipts are real.
it(browserJourney, async()=>{
  const {withApplicationDesk}=await import("./support/applicationDesk.js");
  const {scanPhdApplicationReminders}=await import("../src/modules/plugins/phdApplicationReminders.js");
  const {connectionId,digest,run,hostId}=await confirmedAutomation(["contact","item_progress","submission_received"]);
  const target=await application("Example University","Systems PhD");
  await db.pool.query("UPDATE projects SET settings_json=$2 WHERE id=$1",[project,{overview_template:"phd_application"}]);
  const now=Date.now();
  const day=(n:number)=>iso(now+86400000*n).slice(0,10);
  const signal=deliver({at:now,from:"supervisor@uni.example",body:"I can supervise. Apply through the formal portal and check funding."});
  const request=deliver({at:now+1,body:"Please complete the portal application and provide the proposal."});

  const extra=deliver({at:now+3,body:"Please upload a certified transcript."});
  await syncGmailMailbox(config,db.pool,connectionId);
  expect(await startDueGmailDigests(db.pool,config,20,connectionId)).toBe(1);
  const {call}=await launch(run,(await runningDelivery(digest.id)).run_id,hostId);
  expect((await call("source.gmail.digest.read",{})).httpStatus).toBe(200);
  const apply=async(message:Mail,effect:object)=>{
    const result=await call("plugin.phd_application.mail_fact.apply",{project_id:project,application_id:target,
      expected_revision:(await appRow(target)).revision,source:{kind:"gmail",message_id:message.id,received_at:iso(message.at)},effect});
    expect(result.body,JSON.stringify(result.body)).toMatchObject({data:{outcome:"recorded"}});
  };
  const assistant=randomUUID();
  await seedAgentWithVersion(db.pool,{space,owner,agent:assistant,version:randomUUID()});
  await db.pool.query("UPDATE agents SET source_role_id='phd_application.assistant',source_role_version_id='fixture' WHERE id=$1",[assistant]);
  await new PgProjectAgentRepository(db.pool).upsertActive({spaceId:space,projectId:project,agentId:assistant,userId:owner});
  await seedPhdSearchRuntime(db.pool,space,assistant);
  const url="https://example.edu/systems";
  const criteria=["Systems"];
  await ok(action("plugin.phd_application.opportunity_schedule.confirm",{project_id:project,expected_revision:null,criteria,
    scope_kind:"specific",source_preset:"uk_then_europe",frequency:"weekly",timezone:"UTC",watch_urls:[url]}));
  const at=day(1)+"T16:00:00Z";
  const quotes=["Applications open","Research proposal required","Full scholarship available","Apply by "+at];
  const page=()=>new Response("<main>"+quotes.join(". ")+"</main>",{headers:{"content-type":"text/html"}});
  vi.spyOn(outboundGuard,"pin").mockImplementation(publicAddressGuard.pin);
  const verify=async(followUp:boolean)=>{
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(page());
    await scanPhdSearchSchedules(config);
    const search=(await db.pool.query<AgentRunRecord>("SELECT * FROM runs WHERE agent_id=$1 AND ended_at IS NULL",[assistant])).rows[0]!;
    expect(search).toBeDefined();
    expect(JSON.stringify(search)).not.toContain(signal.body);
    await new PgRouteDecisionRepository(db.pool).routeRun(search);
    expect((await new PgRunRepository(db.pool,config).claimRunExecution({run_id:search.id,space_id:space,started_at:iso(Date.now())})).outcome).toBe("started");
    const launchId=randomUUID();
    await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1 AND status='running'",[search.id,launchId]);
    const token=await new PgRunToolIdentityRepository(db.pool).issue({id:search.id,space_id:space},60000,null,launchId);
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(page());
    const read=await callRunTool(config,search.id,token,"project.reading.read_public",{url});
    expect(read.json(),read.body).toMatchObject({ok:true});
    const {ref,captured_at}=read.json().original_evidence;
    const quote=(i:number)=>({url,excerpt:quotes[i],evidence_ref:ref});
    const results=followUp?[{institution:"Example University",title:"Systems PhD",reference:"Systems",round:"2027",source:url,
      fit:"strong",fit_reason:"Systems",verification:{checked_at:captured_at,status:{state:"open",evidence:quote(0)},
        eligibility:quote(1),funding:quote(2),deadline:{kind:"fixed",at,evidence:quote(3)},conflicts:[]}}]:[];
    const saved=await callRunTool(config,search.id,token,"plugin.phd_application.opportunity_search.save",
      {project_id:project,criteria,sources:[url],source_evidence_refs:[ref],coverage_gaps:[],results});
    expect(saved.json(),saved.body).toMatchObject({data:{outcome:"completed"}});
    await db.pool.query("UPDATE runs SET status='succeeded',ended_at=now() WHERE id=$1",[search.id]);
  };
  await verify(false);
  expect(await readPhdSearchSchedule(db.pool,project,owner,space)).toMatchObject({immediate_pending:false});
  await apply(signal,{kind:"contact",direction:"inbound",email:"supervisor@uni.example",
    progress:{topics:["supervision_available","formal_application_requested","funding_guidance"],next_step:"apply"}});
  expect(await readPhdSearchSchedule(db.pool,project,owner,space)).toMatchObject({immediate_pending:true});
  await verify(true);
  expect((await db.pool.query("SELECT id FROM activity_records WHERE payload_json->>'related_application_id'=$1",[target])).rows).toHaveLength(1);
  const requested=(subject:string)=>({kind:"item_progress",subject,stage:"requested",due_on:day(1)});

  const work=async()=> (await db.pool.query(`SELECT i.label,i.state,t.status,t.id FROM plugin_phd_application.application_items i
    JOIN tasks t ON t.id=i.task_id WHERE i.application_id=$1 ORDER BY i.kind,i.label`,[target])).rows;
  expect(await work()).toEqual([]);
  await db.pool.query("UPDATE spaces SET type='household' WHERE id=$1",[space]);
  await scanPhdApplicationReminders(config);
  await withApplicationDesk(app,config.frontendUrl,space,owner,project,async desk=>{
    await desk.open();
    await desk.verifyPortal(day(1));
    expect(await work()).toMatchObject([{state:"action",status:"inbox"}]);
    expect(await desk.calendar()).toHaveLength(1);
    await apply(request,requested("proposal"));
    await desk.open();
    expect(await desk.calendar()).toHaveLength(2);
    await desk.record("Record sent","Proposal uploaded");
    expect(await work()).toMatchObject([{state:"action",status:"inbox"},{state:"waiting",status:"done"}]);
    await desk.open();
    await desk.record("Record portal receipt","Portal receipt 123");
    expect((await db.pool.query("SELECT status,result_note FROM plugin_phd_application.applications WHERE id=$1",[target])).rows)
      .toEqual([{status:"submitted",result_note:"Portal receipt 123"}]);
    expect(await desk.calendar()).toEqual([]);
    // Submission closes the portal via the Task and effective projection, preserving the stored request.
    expect(await work()).toMatchObject([{status:"done"},{state:"waiting",status:"done"}]);
    const detail=await ok(app.inject({method:"GET",url:"/api/v1/queries/plugin.phd_application.application.get?input="+
      encodeURIComponent(JSON.stringify({project_id:project,application_id:target}))}));
    expect(detail.items).toEqual(expect.arrayContaining([expect.objectContaining({kind:"application",state:"done"}),
      expect.objectContaining({kind:"supplement",state:"waiting"})]));
    await desk.open();
    await desk.record("Confirm received","Proposal received");
    await apply(extra,requested("transcript"));
    const transcript=(await work())[2];
    await scanPhdApplicationReminders(config);
    expect((await db.pool.query("SELECT id FROM activity_records WHERE user_id=$1 AND source_task_id=$2",[owner,transcript.id])).rows).toHaveLength(1);
    expect(await desk.calendar()).toMatchObject([{id:transcript.id}]);
    await desk.open();
    await desk.record("Record sent","Transcript uploaded");
    expect((await work())[2]).toMatchObject({state:"waiting",status:"done"});
    await desk.record("Confirm received","Registrar confirmed the file is complete");
    expect((await work())[2]).toMatchObject({state:"done",status:"done"});
    expect(await desk.calendar()).toEqual([]);
    const reminders=async()=> (await db.pool.query(`SELECT id FROM activity_records WHERE project_id=$1
      AND (source_task_id=$2 OR title='Application still due') ORDER BY id`,[project,transcript.id])).rows;
    const previous=await reminders();
    await scanPhdApplicationReminders(config,new Date(day(2)+"T12:00:00Z"));
    expect(await reminders()).toEqual(previous);
    await db.pool.query("UPDATE gmail_digests SET status='paused' WHERE id=$1",[digest.id]);
    await desk.open();
    await desk.checkInterruption();
  });
});

it(interruptionJourney, { timeout: 120_000 }, async () => {
  const { digest, connectionId } = await confirmedAutomation(["submission_received"]);
  await syncGmailMailbox(config, db.pool, connectionId);
  // Three failed rounds paused the mailbox's only rule: nothing checks it any more.
  await db.pool.query(`UPDATE gmail_digests SET status='paused',failure_count=3,last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  expect(await checkGmailMonitoringHealth(db.pool, config)).toEqual({ alerted: 1, recovered: 0 });
  const { withApplicationDesk } = await import("./support/applicationDesk.js");
  const base = config.frontendUrl;
  await withApplicationDesk(app, base, space, owner, project, async (desk) => {
    const { page } = desk;
    // The Project's overview, then its applications: that following is interrupted and what to do, without the address.
    await page.goto(`${base}/spaces/${space}/apply/projects/${project}/summary`);
    await desk.checkInterruption();
    const updates = page.locator("#gmail-application-updates");
    await updates.getByText("Paused by a problem", { exact: true }).waitFor();
    await updates.getByText(/ask the Agent/i).first().waitFor();
    // The owner's Inbox, in Chinese: the reason, then the rule itself with its next step and the mailbox's separate state.
    await page.addInitScript(() => localStorage.setItem("rainver:locale", "zh-CN"));
    await page.goto(`${base}/spaces/${space}/activity`);
    await page.getByText("申请自动更新已暂停", { exact: true }).waitFor();
    await page.getByText(/原因：连续几轮处理都没有完成。/).waitFor();
    await page.getByRole("link", { name: "查看申请自动更新", exact: true }).click();
    const rules = page.locator("#gmail-application-rules");
    for (const text of ["因故暂停", "原因：连续几轮处理都没有完成。", "没有其他规则使用这个邮箱，因此目前没有检查新邮件。"]) await rules.getByText(text, { exact: true }).waitFor();
    await rules.getByText(/下一步：打开它的对话/).waitFor();
    expect(await rules.getByRole("link", { name: "打开私人对话", exact: true }).getAttribute("href")).toContain(`/chat?session=${digest.session_id}`);
    expect(await page.getByText("还没有监控。", { exact: true }).count()).toBe(0);
    // Confirmed again: the page shows it working without anything left to handle, and the notice says so after ten minutes.
    await db.pool.query(`UPDATE gmail_digests SET status='active',failure_count=0,last_error_code=NULL WHERE id=$1`, [digest.id]);
    await checkGmailMonitoringHealth(db.pool, config);
    await db.pool.query(`UPDATE gmail_monitoring_incidents SET healthy_since=now()-interval '11 minutes' WHERE digest_id=$1`, [digest.id]);
    expect(await checkGmailMonitoringHealth(db.pool, config)).toEqual({ alerted: 0, recovered: 1 });
    await page.goto(`${base}/spaces/${space}/activity`);
    await page.getByText("申请自动更新已重新开启", { exact: true }).waitFor();
    expect(await page.getByText("申请自动更新已暂停", { exact: true }).count()).toBe(0);
    await page.getByRole("link", { name: "查看申请自动更新", exact: true }).click();
    await page.getByText("没有新邮件监控。申请自动更新在对应项目中管理。", { exact: true }).waitFor();
    expect(await rules.count()).toBe(0);
    await page.goto(`${base}/spaces/${space}/apply/projects/${project}/summary`);
    await page.getByRole("heading").first().waitFor();
    expect(await page.getByText(/Gmail 同步中断/).count()).toBe(0);
  });
});

it(workJourney, { timeout: 240_000 }, async () => {
  const reader = randomUUID();
  await seedSpaceMember(db.pool, { space, user: reader });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, reader]);
  for (const user of [peer, reader]) await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, user, {}));
  await db.pool.query(`UPDATE users SET display_name=CASE id WHEN $1 THEN 'Olive Owner' WHEN $2 THEN 'Pat Editor' WHEN $3 THEN 'Rae Reader' END WHERE id IN ($1,$2,$3)`, [owner, peer, reader]);
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  // Three mailboxes, each offered to the Project by its own owner: the Project owner's, the editor's and the reader's.
  const mailboxes: Record<string, string> = {};
  let hostId: string | undefined;
  for (const [user, email] of [[owner, "owner@gmail.example"], [peer, "editor@gmail.example"], [reader, "reader@gmail.example"]] as const) {
    as(user);
    google.profileEmail = email;
    mailboxes[user] = await connect();
    hostId = (await ownerConversation(hostId, user)).hostId;
    await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailboxes[user], purposes: ["application_update"], member_scope: "future", max_tasks: 3 }));
  }
  await mainlineConversation();
  const rules = async () => (await db.pool.query(`SELECT id,owner_user_id,ownership,status,created_by_user_id,local_time,time_zone,run_requested_at,catch_up_next_at,gmail_connection_id
    FROM gmail_digests WHERE project_id=$1 AND kind='application' ORDER BY created_at`, [project])).rows;
  const emails = ["owner@gmail.example", "editor@gmail.example", "reader@gmail.example"];
  const own: Record<string, string> = { [owner]: emails[0]!, [peer]: emails[1]!, [reader]: emails[2]! };
  const shots = process.env.WORK_CENTER_SCREENSHOTS ?? "/tmp/rainver-work-center";
  mkdirSync(shots, { recursive: true });
  const { withApplicationDesk } = await import("./support/applicationDesk.js");
  const base = config.frontendUrl;
  const { signedInPerson } = await import("./support/builtWeb.js");
  // The signed-in person follows `as()`: the shell's identity is the same person the backend authenticates.
  let current = peer;
  const names: Record<string, string> = { [owner]: "Olive Owner", [peer]: "Pat Editor", [reader]: "Rae Reader" };
  const answers = {
    ...signedInPerson(() => ({ userId: current, spaceId: space, spaceType: "team", role: current === owner ? "owner" : "member", displayName: names[current] })),
    // The Automations page's own list of Automation records is not under test here (none exist): served empty. The
    // automation center above it reads and acts through the real backend.
    [`/api/v1/spaces/${space}/automations`]: () => ({ body: [] }),
    // The page's Agent and workflow-template pickers are not under test either (no Agents or templates module here).
    "/api/v1/agents": () => ({ body: [] }),
    "/api/v1/evolution/assets": () => ({ body: [] }),
  };
  await withApplicationDesk(app, base, space, owner, project, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e: Error) => errors.push(e.message));
    page.on("response", async (r: any) => { if (r.url().includes("/api/v1/") && r.status() >= 500) console.error("HTTP", r.request().method(), r.url().replace(/^.*\/api\/v1/, ""), r.status(), (await r.text().catch(() => "")).slice(0, 600)); });
    const signIn = (user: string) => { current = user; as(user); };
    const board = `${base}/spaces/${space}/apply/projects/${project}/board`;
    const center = `${base}/spaces/${space}/automations?project=${project}`;
    const updates = page.locator("#gmail-application-updates");
    const fail = (name: string) => async (error: unknown) => { await page.screenshot({ path: join(shots, `${name}-failed.png`), fullPage: true }); throw new Error(`${name}: ${String(error)}\n${(await page.locator("body").innerText()).slice(0, 3000)}`); };
    const private_ = async () => { const body = await page.locator("body").innerText(); for (const email of emails) if (email !== own[current]) expect(body, email).not.toContain(email); };

    // 1. The editor: their own offer and the Project owner's are usable; the reader's is not offered for rules.
    signIn(peer);
    await page.goto(`${board}#gmail-application-updates`);
    await updates.getByRole("button", { name: "New Project rule" }).click().catch(fail("editor-board"));
    const form = updates.getByRole("form", { name: "New Project rule" });
    await form.getByRole("button", { name: "Mailbox offered to this Project" }).click();
    const options = page.getByRole("option");
    await options.first().waitFor();
    const labels = await options.allInnerTexts();
    expect(labels.some((l: string) => l.includes("Pat Editor"))).toBe(true);
    expect(labels.some((l: string) => l.includes("Olive Owner"))).toBe(true);
    // A reader's offer is usable by the Project's editors (never by the reader, below): ADR 0040 §2.
    expect(labels.some((l: string) => l.includes("Rae Reader"))).toBe(true);
    // Only the viewer's own address may appear (their own offer); other members' mailboxes show a marker and the owner's name.
    for (const label of labels) for (const email of emails.filter((e) => e !== "editor@gmail.example")) expect(label).not.toContain(email);
    // Pick the Project owner's mailbox (another member's offer), once a day at 07:30, and set it up.
    await options.filter({ hasText: "Olive Owner" }).click();
    await form.getByRole("button", { name: "Looking for missed mail" }).click();
    await page.getByRole("option", { name: "Once a day" }).click();
    await form.locator('input[type="time"]').fill("07:30");
    await form.getByRole("button", { name: "Set up" }).click();
    await updates.getByText(/^Set up\. It runs on the owner's offer/).waitFor().catch(fail("editor-created"));
    let [rule] = await rules();
    expect(rule).toMatchObject({ owner_user_id: owner, ownership: "project", status: "active", created_by_user_id: peer, local_time: "07:30", gmail_connection_id: mailboxes[owner] });
    await private_();
    await page.screenshot({ path: join(shots, "en-desktop-default-board-editor.png"), fullPage: true });

    // 2. Reschedule, pause, resume and check now on the Project page; a refresh shows the stored state.
    const item = updates.getByRole("listitem").filter({ hasText: "The Project's rule" }).first();
    await item.getByRole("button", { name: "Change" }).click();
    const schedule = item.getByRole("form", { name: "Looking for missed mail" });
    await schedule.locator('input[type="time"]').fill("09:15");
    await schedule.getByRole("button", { name: "Save schedule" }).click();
    await until(async () => (await rules())[0].local_time === "09:15", "rescheduled from the page");
    await item.getByRole("button", { name: "Close" }).click().catch(() => undefined);
    await item.getByRole("button", { name: "Pause", exact: true }).click();
    await until(async () => (await rules())[0].status === "paused", "paused from the page");
    await page.reload();
    await updates.getByRole("listitem").filter({ hasText: "The Project's rule" }).first().getByRole("button", { name: "Resume", exact: true }).click().catch(fail("editor-resume"));
    await until(async () => (await rules())[0].status === "active", "resumed from the page");
    const slot = (await rules())[0].catch_up_next_at;
    await page.reload();
    await updates.getByRole("listitem").filter({ hasText: "The Project's rule" }).first().getByRole("button", { name: "Check now", exact: true }).click().catch(fail("editor-check"));
    await updates.getByText(/One check was requested/).waitFor().catch(fail("editor-checked"));
    [rule] = await rules();
    expect(rule.run_requested_at).not.toBeNull();
    expect(String(rule.catch_up_next_at)).toBe(String(slot));
    // The worker takes the requested check and finishes it on the owner's mailbox (simulated Gmail, nothing found).
    expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
    await finishCatchUp(mailboxes[owner]!, rule.id);
    expect((await rules())[0].run_requested_at).toBeNull();
    expect(String((await rules())[0].catch_up_next_at)).toBe(String(slot));

    // 3. The automation center, scoped from the Project: the same rule, the same decision, acting through work.center.control.
    await page.goto(center);
    const card = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
    await card.waitFor().catch(fail("center-editor"));
    const projectName = (await db.pool.query(`SELECT name FROM projects WHERE id=$1`, [project])).rows[0].name as string;
    await page.getByText(new RegExp(`Showing the work of ${projectName}\\.`)).waitFor().catch(fail("center-project-name"));
    expect(await page.getByText("Could not load automations.").count()).toBe(0);
    // The Project's, on a schedule only: this instance has no Gmail push, so new mail reaches it by its checks.
    await card.getByText(/· Project · On a schedule/).waitFor();
    expect(await card.getByText(/On arrival and on a schedule/).count()).toBe(0);
    // Its history, from the server to this editor: the finished manual check, nothing found.
    await card.getByRole("button", { name: "History (1)", exact: true }).click().catch(fail("center-history"));
    const history = card.getByTestId("work-history");
    await history.getByText("Manual check", { exact: true }).waitFor().catch(fail("center-history-entry"));
    await history.getByText("Checked: nothing to record", { exact: true }).waitFor();
    // A check asked from the center that the worker has started, then paused there: the pause ends that run at once,
    // unanswered (never left running, never a success), and the history says so after a refresh.
    await card.getByRole("button", { name: "Check now", exact: true }).click().catch(fail("center-check"));
    await until(async () => (await rules())[0].run_requested_at !== null, "checked from the center");
    expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
    await page.reload();
    const running = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
    await running.getByRole("button", { name: "History (2)", exact: true }).click().catch(fail("center-history-running"));
    await running.getByTestId("work-history").getByText("Running", { exact: true }).waitFor().catch(fail("center-history-running-entry"));
    await running.getByRole("button", { name: "Pause", exact: true }).click();
    await until(async () => (await rules())[0].status === "paused", "paused from the center");
    await page.getByText("Paused.", { exact: true }).waitFor();
    expect((await db.pool.query(`SELECT stage,outcome FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_catch_up:%' ORDER BY started_at`, [(await rules())[0].id])).rows)
      .toEqual([{ stage: "finished", outcome: "no_match" }, { stage: "finished", outcome: "unverified" }]);
    expect((await catchUpRow((await rules())[0].id)).catch_up_started_at).toBeNull();
    await page.reload();
    const stopped = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
    await stopped.getByRole("button", { name: "History (2)", exact: true }).click().catch(fail("center-history-stopped"));
    await stopped.getByTestId("work-history").getByText("Ended without evidence", { exact: true }).waitFor().catch(fail("center-history-stopped-entry"));
    expect(await stopped.getByTestId("work-history").getByText("Running", { exact: true }).count()).toBe(0);
    await page.screenshot({ path: join(shots, "en-desktop-default-center-history.png"), fullPage: true });
    await page.reload();
    await page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first().getByRole("button", { name: "Resume", exact: true }).click().catch(fail("center-resume"));
    await until(async () => (await rules())[0].status === "active", "resumed from the center");
    await private_();
    await page.screenshot({ path: join(shots, "en-desktop-default-center-editor.png"), fullPage: true });
    // How new mail reaches it, as this instance does it (no Gmail push here), and its stored rule in the time dialog:
    // the 09:15 set on the Project page in its own zone, never a default.
    const resumed = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
    await resumed.getByTestId("work-push").getByText(/Gmail push is not set up here/).waitFor().catch(fail("center-push"));
    await resumed.getByRole("button", { name: "Change time", exact: true }).click().catch(fail("center-retime"));
    const retime = resumed.getByRole("form", { name: "Change its time rule" });
    await retime.getByText(/^Now: .*09:15/).waitFor().catch(fail("center-retime-current"));
    expect(await retime.getByLabel("Times (HH:MM, comma-separated)").inputValue()).toBe("09:15");
    const zone = String((await rules())[0].time_zone);
    expect(await retime.getByLabel("Time zone").inputValue()).toBe(zone);
    expect(await resumed.getByTestId("work-rule-unknown").count()).toBe(0);
    await page.screenshot({ path: join(shots, "en-desktop-default-center-retime.png"), fullPage: true });
    // A new time from the center moves the same rule in place.
    await retime.getByLabel("Times (HH:MM, comma-separated)").fill("10:40");
    await retime.getByRole("button", { name: "Apply" }).click();
    // Within the owner's offer it applies at once, as the time rule the center sent (its zone kept).
    await until(async () => JSON.stringify((await db.pool.query(`SELECT catch_up_schedule FROM gmail_digests WHERE id=$1`, [(await rules())[0].id])).rows[0].catch_up_schedule)
      === JSON.stringify({ kind: "calendar", times: ["10:40"], timezone: zone }), "rescheduled from the center");
    expect((await rules()).length).toBe(1);

    // 4. The reader: sees the rule and why they cannot change it, on the Project page and in the center; nothing to press.
    signIn(reader);
    await page.goto(`${board}#gmail-application-updates`);
    const readerItem = updates.getByRole("listitem").filter({ hasText: "The Project's rule" }).first();
    await readerItem.waitFor().catch(fail("reader-board"));
    for (const name of ["Pause", "Resume", "Check now", "Change", "Stop"]) expect(await readerItem.getByRole("button", { name, exact: true }).count()).toBe(0);
    expect(await updates.getByRole("button", { name: "New Project rule" }).count()).toBe(0);
    await private_();
    await page.goto(center);
    const readerCard = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
    await readerCard.getByText(/You cannot change it: only the Project’s editors manage it\. Ask an editor of the Project\./).waitFor().catch(fail("reader-center"));
    for (const name of ["Pause", "Resume", "Check now", "Change time"]) expect(await readerCard.getByRole("button", { name, exact: true }).count()).toBe(0);
    // Readers get its safe state and result, never its run history or stored rule; and still a next time, not "no rule".
    expect(await readerCard.getByRole("button", { name: /^History/ }).count()).toBe(0);
    expect(await readerCard.getByText(/has no time rule/i).count()).toBe(0);
    await page.screenshot({ path: join(shots, "en-desktop-default-center-reader.png"), fullPage: true });
    // The reader's Space-wide center lists it too (once, with its Project), the same way.
    await page.goto(`${base}/spaces/${space}/automations`);
    const readerGlobal = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]');
    await readerGlobal.first().waitFor().catch(fail("reader-global"));
    expect(await readerGlobal.count()).toBe(1);
    for (const name of ["Pause", "Resume", "Check now", "Change time"]) expect(await readerGlobal.getByRole("button", { name, exact: true }).count()).toBe(0);
    expect(await readerGlobal.getByRole("button", { name: /^History/ }).count()).toBe(0);
    // Their own PhD reminders only (the editor has theirs too, never listed here).
    expect(await page.locator('[data-testid="work-center-item"][data-category="phd_reminders"]').count()).toBe(1);
    await private_();

    // 4b. A member who leaves the Project loses it from their Space-wide center at once (no notice, no mailbox owner).
    const leaver = randomUUID();
    await seedSpaceMember(db.pool, { space, user: leaver });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, leaver]);
    names[leaver] = "Lee Leaver";
    own[leaver] = "";
    signIn(leaver);
    await page.goto(`${base}/spaces/${space}/automations`);
    await page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first().waitFor().catch(fail("leaver-global"));
    await db.pool.query(`UPDATE project_members SET status='revoked',updated_at=now() WHERE project_id=$1 AND user_id=$2`, [project, leaver]);
    await page.reload();
    await page.getByRole("heading").first().waitFor();
    await until(async () => (await page.locator('[data-testid="work-center-item"]').count()) === 0 || (await page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').count()) === 0, "gone from the leaver's center");
    expect(await page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').count()).toBe(0);
    await private_();
    await page.screenshot({ path: join(shots, "en-desktop-default-global-leaver.png"), fullPage: true });

    // 5. Locales, themes and widths of both surfaces, as the editor.
    signIn(peer);
    for (const [locale, width, height, theme] of [["zh-CN", 390, 844, "dark"], ["zh-CN", 1280, 900, "light"], ["en", 390, 844, "dark"], ["en", 1280, 900, "dark"]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(([l, m]: string[]) => { localStorage.setItem("rainver:locale", l!); localStorage.setItem("rainver:theme", m!); }, [locale, theme]);
      await page.addInitScript(([l, m]: string[]) => { localStorage.setItem("rainver:locale", l!); localStorage.setItem("rainver:theme", m!); }, [locale, theme]);
      const tag = `${locale}-${width < 600 ? "phone" : "desktop"}-${theme}`;
      await page.goto(center);
      await page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first().waitFor().catch(fail(`${tag}-center`));
      expect(await page.evaluate("document.documentElement.classList.contains('theme-light')")).toBe(theme === "light");
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
      await page.screenshot({ path: join(shots, `${tag}-center.png`), fullPage: true });
      // The time dialog with its stored rule, and its history, in this locale, theme and width.
      const themed = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]').first();
      await themed.getByRole("button", { name: locale === "en" ? "Change time" : "修改时间", exact: true }).click().catch(fail(`${tag}-retime`));
      await themed.locator("form").getByText(/10:40/).first().waitFor().catch(fail(`${tag}-retime-current`));
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
      await page.screenshot({ path: join(shots, `${tag}-center-retime.png`), fullPage: true });
      // The Space-wide center (not scoped to a Project) of the same editor, who owns neither the rule's mailbox nor the
      // Project: the Project's rule once, manageable, with its stored rule in the time dialog.
      await page.goto(`${base}/spaces/${space}/automations`);
      const globals = page.locator('[data-testid="work-center-item"][data-category="gmail_application_update"]');
      const global = globals.first();
      await global.waitFor().catch(fail(`${tag}-global`));
      expect(await globals.count()).toBe(1);
      // Personal work stays personal: the reader has PhD reminders in this Project too, but the editor sees only their own.
      expect(await page.locator('[data-testid="work-center-item"][data-category="phd_reminders"]').count()).toBe(1);
      await private_();
      await global.getByRole("button", { name: locale === "en" ? "Change time" : "修改时间", exact: true }).click().catch(fail(`${tag}-global-retime`));
      await global.locator("form").getByText(/10:40/).first().waitFor().catch(fail(`${tag}-global-retime-current`));
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
      await page.screenshot({ path: join(shots, `${tag}-global-retime.png`), fullPage: true });
      await page.goto(`${board}#gmail-application-updates`);
      await updates.getByRole("listitem").first().waitFor().catch(fail(`${tag}-board`));
      expect(await page.evaluate("document.documentElement.scrollWidth <= window.innerWidth + 1")).toBe(true);
      await updates.screenshot({ path: join(shots, `${tag}-board.png`) });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => { localStorage.setItem("rainver:locale", "en"); localStorage.setItem("rainver:theme", "light"); });

    // 6. The owner forgets the mailbox: the Project's rule ends, detached, and the page still lists it as ended, privately.
    as(owner);
    expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailboxes[owner]}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
    const forgot = await app.inject({ method: "DELETE", url: `/api/v1/sources/gmail/connections/${mailboxes[owner]}`, headers: { "idempotency-key": randomUUID() } });
    expect(forgot.statusCode, forgot.body).toBeLessThan(300);
    expect((await rules())[0]).toMatchObject({ status: "ended", gmail_connection_id: null, ownership: "project" });
    for (const user of [peer, reader]) {
      signIn(user);
      await page.goto(`${board}#gmail-application-updates`);
      await updates.getByText(/its mailbox was removed from Rainver by its owner/).waitFor().catch(fail(`forgotten-${user === peer ? "editor" : "reader"}`));
      await private_();
    }
    await updates.screenshot({ path: join(shots, "en-desktop-light-board-forgotten.png") });
    expect(errors).toEqual([]);
  }, answers);
});

// ---------------------------------------------------------------------------
// From Google's push to a processing round, its status in conversation and the owner's notices
// ---------------------------------------------------------------------------

const PUSH = { topic: "projects/rainver-test-proj/topics/gmail-push", subscription: "projects/rainver-test-proj/subscriptions/gmail-push-sub",
  audience: "https://rainver.example/api/v1/sources/gmail/push", account: "gmail-push@rainver-test-proj.iam.gserviceaccount.com" };

/** The same instance with Gmail push set up (a synthetic Pub/Sub subscription). */
async function withPush() {
  await app.close();
  config = loadConfig({
    SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: config.rainverHome, GMAIL_OAUTH_CLIENT_ID: CLIENT_ID, GMAIL_OAUTH_CLIENT_SECRET: "gmail-client-secret-fixture",
    GMAIL_OAUTH_REDIRECT_URI: "http://localhost:3000/api/v1/sources/gmail/oauth/callback",
    GMAIL_PUBSUB_TOPIC: PUSH.topic, GMAIL_PUBSUB_SUBSCRIPTION: PUSH.subscription, GMAIL_PUBSUB_PUSH_AUDIENCE: PUSH.audience, GMAIL_PUBSUB_PUSH_SERVICE_ACCOUNT: PUSH.account,
  });
  app = buildModuleServer(config, [sourcesModule, systemActionsModule, proposalsModule, runsModule, contentAccessModule]);
  createPluginHost([plugin]).activate(app, config);
  await app.ready();
  __setGmailPushForTests({ guard: publicAddressGuard });
}
/** A push exactly as Pub/Sub delivers it: Google-signed, naming the mailbox and its current history id. */
async function googlePush() {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const head = `${part({ alg: "RS256", kid: "push-kid", typ: "JWT" })}.${part({ iss: "https://accounts.google.com", aud: PUSH.audience, email: PUSH.account, email_verified: true, iat: now, exp: now + 3600 })}`;
  const token = `${head}.${createSign("RSA-SHA256").update(head).sign(pushKey.privateKey).toString("base64url")}`;
  const res = await app.inject({ method: "POST", url: "/api/v1/sources/gmail/push", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    payload: JSON.stringify({ subscription: PUSH.subscription, message: { messageId: randomUUID(), publishTime: new Date().toISOString(),
      data: Buffer.from(JSON.stringify({ emailAddress: "owner@gmail.example", historyId: google.historyId })).toString("base64") } }) });
  expect(res.statusCode, res.body).toBe(204);
}
/** Runs every queued mailbox sync Job through its registered handler, as the worker would. */
async function runSyncJobs(): Promise<number> {
  const registry = new JobHandlerRegistry();
  registerGmailMailboxSyncJob(registry, config);
  const jobs = (await db.pool.query(`UPDATE jobs SET status='running' WHERE job_type='gmail_mailbox_sync' AND status='pending' RETURNING id,payload_json`)).rows;
  for (const job of jobs) {
    await registry.get("gmail_mailbox_sync")!({ id: job.id, payload: job.payload_json } as never);
    await db.pool.query(`UPDATE jobs SET status='completed' WHERE id=$1`, [job.id]);
  }
  return jobs.length;
}
const deliveries = async (digestId: string) => (await db.pool.query(`SELECT status,jsonb_array_length(message_ids) AS n,run_id FROM gmail_digest_deliveries WHERE digest_id=$1 ORDER BY created_at`, [digestId])).rows;

it("starts a round from Google's push alone, batches what arrives meanwhile, and never holds new mail longer than the short wait", async () => {
  await withPush();
  const { digest, run, hostId } = await confirmedAutomation();
  // Accepting the card queued the first sync; it asks Google for the watch, which Google answers with a push.
  expect(await runSyncJobs()).toBe(1);
  await googlePush();
  expect(await runSyncJobs()).toBe(0);
  expect(await deliveries(digest.id)).toEqual([]);

  // New mail: push → Job → recorded → Run, with no heartbeat in between.
  const first = deliver();
  await googlePush();
  expect(await runSyncJobs()).toBe(1);
  expect(await deliveries(digest.id)).toEqual([{ status: "running", n: 1, run_id: expect.any(String) }]);
  // While it runs, more mail and repeated pushes record it once and start nothing beside it.
  const second = deliver(), third = deliver();
  await googlePush();
  await googlePush();
  await runSyncJobs();
  await startDueGmailDigests(db.pool, config);
  expect((await items(digest.id)).map((row) => [row.google_message_id, row.status])).toEqual([first, second, third].map((mail) => [mail.id, "pending"]));
  expect(await deliveries(digest.id)).toHaveLength(1);

  const round = async (expected: Mail[]) => {
    const { run_id } = await runningDelivery(digest.id);
    const { call, tool } = await launch(run, run_id, hostId);
    expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
    for (const mail of expected) expect(JSON.stringify(await tool("source.gmail.application_updates.flag", { message_id: mail.id, reason: "no_update" }))).toContain("no_update");
    expect(await settleAs(run_id, digest.session_id, "succeeded", "Checked.")).not.toBeNull();
    await releaseThread(run_id);
  };
  // The round's run record says what really started it: the push that found its mail (`found_by`), not a later guess.
  expect((await items(digest.id)).length).toBe(3);
  expect((await db.pool.query(`SELECT DISTINCT found_by FROM gmail_digest_mail_items WHERE digest_id=$1`, [digest.id])).rows).toEqual([{ found_by: "push" }]);
  expect((await db.pool.query(`SELECT trigger_source FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_delivery:%'`, [digest.id])).rows).toEqual([{ trigger_source: "push" }]);
  await round([first]);
  // Mail was already waiting: the next round is due at once, with both messages in one Run.
  expect(await startDueGmailDigests(db.pool, config)).toBe(1);
  expect(await deliveries(digest.id)).toMatchObject([{ status: "delivered", n: 1 }, { status: "running", n: 2 }]);
  await round([second, third]);

  // Everything is done: the next mail waits for the short batch, counted from that settlement and never extended.
  const due = async () => new Date((await db.pool.query(`SELECT next_run_at FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].next_run_at).getTime();
  const until = await due();
  expect(until - Date.now()).toBeGreaterThan(30_000);
  expect(until - Date.now()).toBeLessThanOrEqual(60_000);
  deliver();
  await googlePush();
  await runSyncJobs();
  deliver();
  await googlePush();
  await runSyncJobs();
  expect(await due()).toBe(until);
  expect(await deliveries(digest.id)).toHaveLength(2);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  expect(await startDueGmailDigests(db.pool, config)).toBe(1);
  expect((await deliveries(digest.id))[2]).toMatchObject({ status: "running", n: 2 });
  // Without new mail nothing runs: pushes and checks alone never start a model.
  await round((await items(digest.id)).filter((row) => row.status === "pending").map((row) => google.messages.get(row.google_message_id)!));
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  google.historyId += 5;
  await googlePush();
  await runSyncJobs();
  expect(await startDueGmailDigests(db.pool, config)).toBe(0);
  expect(await deliveries(digest.id)).toHaveLength(3);

  // The permission ends: a push still arrives, and records and starts nothing.
  await endGmailDigestIn(db.pool as never, { spaceId: space, userId: owner }, digest.id).catch(() => null);
  const before = (await items(digest.id)).length;
  deliver();
  await googlePush();
  await runSyncJobs();
  expect(await startDueGmailDigests(db.pool, config)).toBe(0);
  expect(await items(digest.id)).toHaveLength(before);
});

it("answers in conversation whether monitoring works: in full to the mailbox owner alone, content-free to the Project, nothing to others", async () => {
  await withPush();
  const viewer = randomUUID(), outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: viewer });
  await seedSpaceMember(db.pool, { space, user: outsider });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, viewer]);
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const status = async (runId: string) => (await gmailMonitoringStatus(db.pool, config, runId, space)).modelResult as any;
  // Nothing monitored yet: an answer, not a permission request.
  const peerTurn = await privateMemberTurn(peer);
  // Privacy: another member's private automation is never shown, and the answer never lets anyone infer whether one exists.
  const empty = await status(peerTurn);
  expect(empty).toMatchObject({ ok: true, mailboxes: [], application_updates: [], project_automations: [],
    next_step: expect.stringContaining("Another member's private automation is not shown") });
  expect(empty.next_step).toContain("A missing personal mailbox or rule says nothing about shared Gmail");
  expect(empty.next_step).not.toMatch(/no other member|nobody else|there are none/i);

  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, {}, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  const digest = (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [drafted.modelResult.proposal_id])).rows[0];
  // Agents may no longer read this mailbox on demand: the status needs no such permission.
  await runSyncJobs();
  const own = await privateMemberTurn(owner);
  expect(await status(own)).toMatchObject({ ok: true, mailboxes: [{ mode: "scheduled", push: "starting", explanation: expect.stringContaining("not real-time") }] });
  await googlePush();
  deliver(); deliver();
  await googlePush();
  await runSyncJobs();
  const calls = google.calls.length;
  const before = (await db.pool.query(`SELECT (SELECT count(*) FROM gmail_read_audit_events)::int AS audit,(SELECT count(*) FROM plugin_data_grants)::int AS grants,(SELECT count(*) FROM jobs)::int AS jobs`)).rows[0];

  // The owner, where only they read: address, times and counts — through the real Agent tool transport.
  const agentTurn = await ownerTurn(privateRun, privateSession, ["source.gmail.monitoring.status"]);
  const viaTool = await toolCall(await loadRunRow(agentTurn), "source.gmail.monitoring.status", {}) as { modelResult?: unknown };
  expect(JSON.stringify(viaTool)).toContain("Working in real time");
  const full = await status(own);
  expect(full.mailboxes).toEqual([expect.objectContaining({ mailbox_email: "owner@gmail.example", mode: "realtime", push: "confirmed", active_application_updates: 1, active_monitors: 0,
    last_push_at: expect.any(String), last_success_at: expect.any(String), explanation: expect.stringContaining("Working in real time") })]);
  expect(full.application_updates).toEqual([expect.objectContaining({ digest_id: digest.id, status: "active", processing: true, waiting_messages: 2, mailbox_email: "owner@gmail.example", project_name: expect.any(String) })]);

  // The owner in the Room, the peer and a read-only viewer: the same mode, and nothing that follows the mailbox.
  for (const [turnId, list] of [[room.run, "application_updates"], [peerTurn, "project_automations"], [await privateMemberTurn(viewer), "project_automations"]] as const) {
    const seen = await status(turnId);
    expect(seen[list]).toEqual([expect.objectContaining({ digest_id: digest.id, monitoring: { mode: "realtime", check_interval_seconds: 300, action: "none" }, explanation: expect.stringContaining("in real time") })]);
    const text = JSON.stringify(seen);
    for (const hidden of ["owner@gmail.example", "waiting_messages", "last_push_at", "last_success_at", "next_check_at", "push_expires_at", SUBJECT_MARK]) expect(text).not.toContain(hidden);
    if (list === "application_updates") expect(seen).not.toHaveProperty("mailboxes");
    else expect(seen.mailboxes).toEqual([]);
  }
  as(viewer);
  const page = await app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` });
  expect(page.json().data.automations[0].monitoring).toEqual({ mode: "realtime", check_interval_seconds: 300, action: "none" });
  expect(page.body).not.toContain("last_push_at");
  as(owner);
  // Someone outside the Project, an automation Run and a conversation read by an outsider get no status.
  expect(await status(await privateMemberTurn(outsider))).toMatchObject({ ok: false, error: "gmail_monitoring_own_turn_required" });
  const automated = await privateMemberTurn(owner);
  await db.pool.query(`UPDATE runs SET trigger_origin='automation' WHERE id=$1`, [automated]);
  expect(await status(automated)).toMatchObject({ ok: false });
  // A private conversation outside any Project answers too, for the person's own rules of every Project they read.
  const personal = await privateMemberTurn(owner);
  await db.pool.query(`UPDATE sessions SET project_id=NULL WHERE id=(SELECT session_id FROM runs WHERE id=$1)`, [personal]);
  await db.pool.query(`UPDATE runs SET project_id=NULL WHERE id=$1`, [personal]);
  expect(await status(personal)).toMatchObject({ ok: true, mailboxes: [{ mode: "realtime" }], application_updates: [{ digest_id: digest.id }], project_automations: [] });
  // Asking read no mail, sent nothing to Google and changed no permission or queue.
  expect(google.calls).toHaveLength(calls);
  expect((await db.pool.query(`SELECT (SELECT count(*) FROM gmail_read_audit_events)::int AS audit,(SELECT count(*) FROM plugin_data_grants)::int AS grants,(SELECT count(*) FROM jobs)::int AS jobs`)).rows[0]).toEqual(before);

  // Checks that stop arriving are never called real-time, whatever was recorded last.
  await db.pool.query(`UPDATE gmail_mailbox_sync_states SET next_poll_at=now()-interval '20 minutes',last_success_at=now()-interval '25 minutes'`);
  expect((await status(own)).mailboxes[0]).toMatchObject({ mode: "delayed", explanation: expect.stringContaining("Not working normally") });
  expect((await status(peerTurn)).project_automations[0].monitoring).toMatchObject({ mode: "delayed", action: "wait" });
  // Paused by hand: the Project sees the pause, not what else the mailbox is used for.
  // A personal rule that posts into a Project conversation stays its owner's: where it posts never makes it shared,
  // so an editor of the Project is refused and the owner pauses it.
  expect((await setGmailApplicationUpdatesStatus(db.pool, peerTurn, space, { digest_id: digest.id, status: "paused" }, config)).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_owner_only" });
  expect((await db.pool.query(`SELECT status,ownership FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ status: "active", ownership: "personal" });
  expect((await setGmailApplicationUpdatesStatus(db.pool, own, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true });
  expect((await status(peerTurn)).project_automations[0]).toMatchObject({ status: "paused", monitoring: { mode: "paused", action: "none" } });
  // The authorization is lost: the owner learns why; the Project sees only that the shared rule ended and that its owner
  // must reconnect — no time, count or mailbox detail.
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  const lost = await status(own);
  expect(lost.mailboxes[0]).toMatchObject({ mode: "stopped", last_error_code: "gmail_reauth_required", next_check_at: null });
  expect(lost.application_updates[0]).toMatchObject({ status: "ended", monitoring: null, last_error_code: "gmail_reauth_required" });
  const ended = (await status(peerTurn)).project_automations;
  expect(ended).toEqual([expect.objectContaining({ digest_id: digest.id, status: "ended", last_error_code: "gmail_reauth_required", monitoring: null,
    last_completed_at: null, retry_at: null, processing: false, failure_count: 0, explanation: expect.stringContaining("reconnects it and confirms a new card") })]);
  expect(JSON.stringify(ended)).not.toContain("@");
});

it("tells the owner when an automation pauses for a reason or gets stuck, and that a lost mailbox needs a new card, but not about their own pause", async () => {
  const { digest, connectionId } = await confirmedAutomation();
  await runSyncJobs();
  const pass = () => checkGmailMonitoringHealth(db.pool, config);
  const notices = async () => (await db.pool.query(`SELECT title,content,status,owner_user_id,visibility,payload_json FROM activity_records WHERE payload_json->>'alert_kind'='gmail_monitoring_health' ORDER BY created_at`)).rows;
  const earlier = (column: string, interval: string) => db.pool.query(`UPDATE gmail_monitoring_incidents SET ${column}=now()-interval '${interval}'`);
  await db.pool.query(`UPDATE gmail_digests SET status='paused' WHERE id=$1`, [digest.id]);
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  // Mail that waits and waits with nothing finishing.
  await db.pool.query(`UPDATE gmail_digests SET status='active' WHERE id=$1`, [digest.id]);
  await newMail(connectionId, digest.id, 1);
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  await db.pool.query(`UPDATE gmail_digest_mail_items SET recorded_at=now()-interval '31 minutes'`);
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  await earlier("first_seen_at", "6 minutes");
  expect(await pass()).toEqual({ alerted: 1, recovered: 0 });
  expect(await notices()).toMatchObject([{ title: "Automatic application updates are stuck", owner_user_id: owner, visibility: "private" }]);
  // The owner's own page judges the rule the same way, apart from the mailbox, which goes on being checked.
  const ownRules = async () => (await app.inject({ method: "GET", url: "/api/v1/sources/gmail/digests" })).json().digests;
  const mailbox = async () => (await app.inject({ method: "GET", url: "/api/v1/sources/gmail/monitors" })).json().sync[0];
  expect(await ownRules()).toMatchObject([{ id: digest.id, status: "active", attention: "stuck" }]);
  expect((await mailbox()).mode).toBe("scheduled");
  // Then it pauses itself: the worse notice replaces it at once, and only once.
  await db.pool.query(`UPDATE gmail_digests SET status='paused',last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  expect(await pass()).toEqual({ alerted: 1, recovered: 0 });
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  const [paused] = await notices();
  expect(paused).toMatchObject({ title: "Automatic application updates were paused", payload_json: { digest_id: digest.id, error_code: "gmail_digest_run_failed", state: "problem" } });
  expect(JSON.stringify(paused)).not.toContain("owner@gmail.example");
  // It was the mailbox's only rule, so the mailbox is not checked at all now: the page still shows the rule and why.
  expect((await mailbox()).mode).toBe("off");
  expect(await ownRules()).toMatchObject([{ id: digest.id, status: "paused", attention: "paused", last_error_code: "gmail_digest_run_failed" }]);
  // To nobody else: neither the rule, its reason, nor the notice.
  for (const other of [peer, admin]) {
    as(other);
    expect(await ownRules()).toEqual([]);
    expect((await app.inject({ method: "GET", url: "/api/v1/activity?limit=50" })).body).not.toContain("gmail_monitoring_health");
  }
  as(owner);
  // With another rule on the same mailbox that one is checked as usual, and this one still stands apart.
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [randomUUID(), space, owner, connectionId]);
  expect((await mailbox()).mode).toBe("scheduled");
  expect(await ownRules()).toMatchObject([{ attention: "paused" }]);
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  await db.pool.query(`DELETE FROM gmail_monitor_rules`);
  // Confirmed again and working.
  await db.pool.query(`UPDATE gmail_digests SET status='active',last_error_code=NULL,last_delivered_at=now() WHERE id=$1`, [digest.id]);
  await pass();
  await earlier("healthy_since", "11 minutes");
  expect(await pass()).toEqual({ alerted: 0, recovered: 1 });
  expect(await notices()).toMatchObject([{ title: "Automatic application updates are on again", payload_json: { state: "recovered" } }]);

  // Google refuses the mailbox: its consent and rule end. One notice names the mailbox; reconnecting says a new card is needed.
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  expect((await db.pool.query(`SELECT status,last_error_code FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0]).toEqual({ status: "ended", last_error_code: "gmail_reauth_required" });
  expect(await pass()).toEqual({ alerted: 1, recovered: 0 });
  expect((await notices()).map((row) => [row.title, row.status])).toEqual(expect.arrayContaining([["Gmail monitoring stopped: reconnect your mailbox", "raw"]]));
  expect(await ownRules()).toMatchObject([{ status: "ended", attention: "new_card", last_error_code: "gmail_reauth_required" }]);
  expect(await connect()).toBe(connectionId);
  await pass();
  await earlier("healthy_since", "11 minutes");
  expect(await pass()).toEqual({ alerted: 0, recovered: 1 });
  const recovered = (await notices()).find((row) => row.title === "Your Gmail mailbox is connected again")?.content;
  expect(recovered).toContain("need a new confirmation card");
  // Only application updates used this mailbox: the notice does not claim that monitoring continues.
  expect(recovered).toContain("Monitoring did not resume");
  expect(recovered).not.toContain("continue by themselves");
});

it.each(["pause", "Agent reads turned off", "disconnect"])("withdraws the notice of a recovered automation without a word after the owner's own %s", async (stop) => {
  const { digest, connectionId } = await confirmedAutomation();
  const pass = () => checkGmailMonitoringHealth(db.pool, config);
  const notices = async () => (await db.pool.query(`SELECT title,status,payload_json->>'state' AS state FROM activity_records WHERE payload_json->>'alert_kind'='gmail_monitoring_health'`)).rows;
  await db.pool.query(`UPDATE gmail_digests SET status='paused',last_error_code='gmail_digest_run_failed' WHERE id=$1`, [digest.id]);
  expect(await pass()).toEqual({ alerted: 1, recovered: 0 });
  await db.pool.query(`UPDATE gmail_digests SET status='active',last_error_code=NULL WHERE id=$1`, [digest.id]);
  await pass();
  await db.pool.query(`UPDATE gmail_monitoring_incidents SET healthy_since=now()-interval '11 minutes'`);
  expect(await pass()).toEqual({ alerted: 0, recovered: 1 });
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  expect(await notices()).toEqual([{ title: "Automatic application updates are on again", status: "raw", state: "recovered" }]);
  if (stop === "pause") await ok(action("source.gmail.digest.set_status", { digest_id: digest.id, status: "paused" }));
  else if (stop === "disconnect") expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${connectionId}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  else await ok(action("source.gmail.connection.set_agent_read", { connection_id: connectionId, enabled: false }));
  expect(await pass()).toEqual({ alerted: 0, recovered: 0 });
  expect(await notices()).toEqual([{ title: "Automatic application updates are on again", status: "archived", state: "recovered" }]);
  expect((await db.pool.query(`SELECT 1 FROM gmail_monitoring_incidents`)).rows).toEqual([]);
});

it("monitoring.status.list: every kind in the person's own turn, only what each Project reader may see in a shared one, nothing for an unasked turn", async () => {
  const outsider = randomUUID();
  await seedSpaceMember(db.pool, { space, user: outsider });
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run: privateRun, session: privateSession, agent } = await ownerConversation();
  const room = await ownerRoomTurn(privateRun, privateSession, [owner, peer]);
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, room.run, space, {}, randomUUID());
  expect((await accept(String(drafted.modelResult.proposal_id))).statusCode).toBe(200);
  await runSyncJobs();
  // Automations: the owner's personal one, the owner's Project one, and the peer's personal one. Their prompts are never read out.
  const automation = (id: string, ownerId: string, projectId: string | null, name: string, status = "active") => db.pool.query(
    `INSERT INTO automations (id,space_id,owner_user_id,agent_id,project_id,name,trigger_type,status,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'schedule',$7,$8::jsonb,now(),now())`,
    [id, space, ownerId, agent, projectId, name, status, JSON.stringify({ target_type: "agent", cron: "0 9 * * *", timezone: "UTC", prompt: "SECRET PROMPT TEXT" })]);
  const personal = randomUUID(), shared = randomUUID(), peers = randomUUID();
  await automation(personal, owner, null, "Owner personal brief");
  await automation(shared, owner, project, "Project weekly review", "paused");
  await automation(peers, peer, null, "Peer private reminder");
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'automation',$2,'space',$3,$3,$4,'active',now()+interval '1 day','{}','{}',now(),now())`, [randomUUID(), personal, space, owner]);
  await new PgDailyReportSettingsRepository(db.pool).getOrCreate(space, owner);
  const list = async (runId: string, input: Record<string, unknown> = {}) => (await listMonitoringStatus(db.pool, config, runId, space, input)).modelResult as any;
  const names = (result: any) => result.items.map((item: any) => item.title);
  const before = (await db.pool.query(`SELECT (SELECT count(*) FROM gmail_read_audit_events)::int AS audit,(SELECT count(*) FROM jobs)::int AS jobs,(SELECT count(*) FROM proposals)::int AS proposals`)).rows[0];
  const calls = google.calls.length;

  // The owner where only they read, through the real Agent tool transport: every kind, with the mailbox and times.
  const ownTurn = await ownerTurn(privateRun, privateSession, ["monitoring.status.list"]);
  const viaTool = JSON.stringify(await toolCall(await loadRunRow(ownTurn), "monitoring.status.list", {}));
  expect(viaTool).toContain("Owner personal brief");
  expect(viaTool).not.toContain("SECRET PROMPT TEXT");
  const own = await list(ownTurn);
  expect(own).toMatchObject({ ok: true, audience: "private", withheld: [], unavailable: [], next_cursor: null });
  const kinds = new Set(own.items.map((item: any) => item.category));
  for (const kind of ["gmail_mailbox", "gmail_application_update", "automation", "daily_capture_report", "phd_reminders"]) expect(kinds, kind).toContain(kind);
  expect(own.items.find((item: any) => item.category === "gmail_mailbox")).toMatchObject({ title: "owner@gmail.example", owner: "you", detail_tool: "source.gmail.monitoring.status" });
  expect(own.items.find((item: any) => item.id === personal)).toMatchObject({ state: "active", delivery: "scheduled", next_run_at: expect.any(String), owner: "you", project_name: null });
  expect(own.items.find((item: any) => item.id === shared)).toMatchObject({ state: "paused", delivery: "manual", next_run_at: null, project_name: expect.any(String) });
  expect(names(own)).not.toContain("Peer private reminder");
  expect(JSON.stringify(own)).not.toContain("SECRET PROMPT TEXT");
  // Nothing was read, sent, queued or proposed to answer it.
  expect(google.calls.length).toBe(calls);
  expect((await db.pool.query(`SELECT (SELECT count(*) FROM gmail_read_audit_events)::int AS audit,(SELECT count(*) FROM jobs)::int AS jobs,(SELECT count(*) FROM proposals)::int AS proposals`)).rows[0]).toEqual(before);

  // Pages follow one order without repeats or gaps; a foreign or forged cursor is refused, not reinterpreted.
  const seen: string[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const next = await list(ownTurn, { limit: 2, ...(cursor ? { cursor } : {}) });
    seen.push(...next.items.map((item: any) => `${item.category}:${item.id}`));
    if (!next.next_cursor) break;
    cursor = next.next_cursor;
  }
  expect(seen).toEqual(own.items.map((item: any) => `${item.category}:${item.id}`));
  const first = await list(ownTurn, { limit: 1 });
  expect(await list(ownTurn, { limit: 1, cursor: first.next_cursor, categories: ["automation"] })).toMatchObject({ ok: false, error: "monitoring_cursor_invalid" });
  expect(await list(ownTurn, { cursor: "bm90LWEtY3Vyc29y" })).toMatchObject({ ok: false, error: "monitoring_cursor_invalid" });
  expect((await list(ownTurn, { categories: ["automation"] })).items.every((item: any) => item.category === "automation")).toBe(true);

  // A Room every reader of which reads the Project: the Project's own kinds only, the owner's private kinds withheld, never empty.
  const roomTurn = await ownerTurn(privateRun, room.session, ["monitoring.status.list"], "selected_users");
  await grantRunReaders(roomTurn, [owner, peer]);
  const inRoom = await list(roomTurn);
  expect(inRoom).toMatchObject({ ok: true, audience: "project_shared" });
  expect(inRoom.withheld).toEqual(expect.arrayContaining(["gmail_mailbox", "gmail_monitor", "gmail_digest", "daily_capture_report", "phd_reminders", "source_channel"]));
  expect(names(inRoom)).toContain("Project weekly review");
  expect(names(inRoom)).not.toContain("Owner personal brief");
  expect(inRoom.items.some((item: any) => item.category === "gmail_application_update")).toBe(true);
  expect(JSON.stringify(inRoom)).not.toContain("owner@gmail.example");
  expect(inRoom.next_step).toContain("withheld kinds are the person's own");

  // The peer alone: the owner's shared automation and shared Gmail rule as another member's, none of the owner's own.
  const peerOwn = await list(await privateMemberTurn(peer));
  expect(peerOwn.audience).toBe("private");
  expect(names(peerOwn)).toEqual(expect.arrayContaining(["Project weekly review", "Peer private reminder"]));
  expect(names(peerOwn)).not.toContain("Owner personal brief");
  expect(peerOwn.items.find((item: any) => item.category === "gmail_application_update")).toMatchObject({ owner: "other", last_run_at: expect.toSatisfy((value: unknown) => value === null || typeof value === "string") });
  expect(JSON.stringify(peerOwn)).not.toContain("owner@gmail.example");
  expect(peerOwn.items.find((item: any) => item.category === "gmail_mailbox")).toBeUndefined();

  // A Space member outside the Project sees nothing of it: a conversation of a Project they cannot read is not
  // theirs to ask in, and their own chat outside any Project lists none of the Project's kinds.
  expect(await list(await privateMemberTurn(outsider))).toMatchObject({ ok: false, error: "monitoring_own_turn_required" });
  const outside = await list(await privateMemberTurn(outsider, null));
  expect(outside).toMatchObject({ ok: true, audience: "private" });
  expect(names(outside)).not.toEqual(expect.arrayContaining(["Project weekly review"]));
  expect(JSON.stringify(outside)).not.toMatch(/Owner personal brief|Peer private reminder|owner@gmail\.example/);

  // A turn nobody asked in (an Automation's, a delegation's) gets no answer at all.
  for (const origin of ["automation", "delegation", "system"]) {
    const unasked = await ownerTurn(privateRun, privateSession, ["monitoring.status.list"]);
    await db.pool.query(`UPDATE runs SET trigger_origin=$2 WHERE id=$1`, [unasked, origin]);
    expect(await list(unasked), origin).toMatchObject({ ok: false, error: "monitoring_own_turn_required" });
  }

  // Google refuses the mailbox: the shared rule ends. The owner sees why and what to do; the peer and the Room see
  // only that it ended and that its owner must act — no time, count or address.
  const connectionId = (await db.pool.query(`SELECT id FROM gmail_connections WHERE space_id=$1`, [space])).rows[0].id;
  await withTransaction(db.pool, async (tx) => changeGmailMailboxStatus(tx, (await tx.query(`SELECT * FROM gmail_connections WHERE id=$1`, [connectionId])).rows[0], { status: "reauth_required", error: "invalid_grant" }));
  const ruleOf = (result: any) => result.items.find((item: any) => item.category === "gmail_application_update");
  const lost = await list(ownTurn);
  expect(lost.items.find((item: any) => item.category === "gmail_mailbox")).toMatchObject({ state: "needs_owner", last_error_code: "gmail_reauth_required", next_run_at: null });
  expect(ruleOf(lost)).toMatchObject({ owner: "you", state: "needs_owner", delivery: "manual", last_error_code: "gmail_reauth_required" });
  for (const result of [await list(await privateMemberTurn(peer)), await list(roomTurn)]) {
    expect(ruleOf(result)).toMatchObject({ state: "needs_owner", delivery: "manual", last_run_at: null, last_success_at: null, retry_at: null, next_run_at: null,
      last_error_code: "gmail_reauth_required" });
    expect(JSON.stringify(result)).not.toContain("owner@gmail.example");
  }

  // Reconnecting restores the mailbox, not the ended rule or its consent: every view still says a new card is owed.
  expect(await connect()).toBe(connectionId);
  const reconnected = await list(ownTurn);
  // The owner's own status keeps the rule's own reason once the mailbox is back; it still waits for them, never "ended for good".
  expect(ruleOf(reconnected)).toMatchObject({ state: "needs_owner", delivery: "manual", last_error_code: "gmail_reauth_required",
    next_step: expect.stringContaining("does not restart it") });
  expect(reconnected.items.find((item: any) => item.category === "gmail_mailbox")).toMatchObject({ state: "needs_owner" });
  expect(ruleOf(await list(roomTurn))).toMatchObject({ state: "needs_owner", delivery: "manual" });
  expect((await db.pool.query(`SELECT status FROM gmail_digests WHERE kind='application'`)).rows).toEqual([{ status: "ended" }]);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE connection_id=$1 AND status='active' AND purpose='application_update'`, [connectionId])).rows[0].n).toBe(0);

  // More than a kind's bound: reported as truncated with the bounded count, never silently cut.
  await db.pool.query(`INSERT INTO automations (id,space_id,owner_user_id,agent_id,project_id,name,trigger_type,status,config_json,created_at,updated_at)
    SELECT gen_random_uuid()::text,$1,$2,$3,NULL,'Bulk '||n,'manual','active','{"target_type":"agent"}'::jsonb,now(),now() FROM generate_series(1,201) n`, [space, owner, agent]);
  const many = await list(ownTurn, { categories: ["automation"], limit: 50 });
  expect(many).toMatchObject({ ok: true, truncated: ["automation"], counts: { automation: 200 }, next_cursor: expect.any(String) });
  expect(many.next_step).toContain("truncated kinds have more items than were read");

  // A kind that cannot be read now is unavailable — unknown, not empty — and the other kinds still answer.
  await db.pool.query(`ALTER TABLE source_post_processing_rules RENAME TO source_post_processing_rules_hidden`);
  try {
    const partial = await list(ownTurn, { categories: ["source_processing_rule", "daily_capture_report"] });
    expect(partial).toMatchObject({ ok: true, unavailable: ["source_processing_rule"], counts: { daily_capture_report: 1 } });
    expect(partial.counts).not.toHaveProperty("source_processing_rule");
    expect(partial.next_step).toContain("say their status is unknown");
  } finally {
    await db.pool.query(`ALTER TABLE source_post_processing_rules_hidden RENAME TO source_post_processing_rules`);
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// ADR 0034 §1a: the daily catch-up check. Push (or another rule's checks) still triggers new mail; the frequent fallback
// check of the mailbox is replaced, for this automation, by one dated scan a day at the owner's local time.
// ---------------------------------------------------------------------------------------------------------------------

const DAILY = { mode: "daily" as const, local_time: "21:30", time_zone: "Asia/Shanghai" };
const catchUpRow = async (digestId: string) => (await db.pool.query(
  `SELECT status,proposal_id,grant_id,agent_id,covered_until,local_time,time_zone,catch_up_next_at,catch_up_checked_until,catch_up_started_at,catch_up_last_at,
          catch_up_last_found,catch_up_partial,mail_recovery_after,notice_session_id FROM gmail_digests WHERE id=$1`, [digestId])).rows[0];
const syncRow = async (connectionId: string) => (await db.pool.query(`SELECT next_poll_at,last_success_at FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
const cardOf = async (id: unknown) => (await db.pool.query(`SELECT status,payload_json,summary FROM proposals WHERE id=$1`, [id])).rows[0];
/** The owner's schedule-only card, drafted in their private conversation. */
async function scheduleCard(run: string, fallback_check: Record<string, unknown>) {
  const drafted = await proposeGmailApplicationUpdates(db.pool, config, run, space, { fallback_check } as never, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted.modelResult)).toMatchObject({ ok: true });
  return String(drafted.modelResult.proposal_id);
}
/** Runs the mailbox's syncs until the running daily check settled (the mailbox's own check goes first). */
async function finishCatchUp(connectionId: string, digestId: string) {
  for (let round = 0; round < 6 && (await catchUpRow(digestId)).catch_up_started_at !== null; round += 1) {
    await db.pool.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=NULL WHERE gmail_connection_id=$1`, [connectionId]);
    expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  }
  expect((await catchUpRow(digestId)).catch_up_started_at).toBeNull();
}

it("ADR 0040: a person's own rule starts no missed-mail check while its Project is archived — only its slot moves, no run is opened — and its next slot runs once the Project is active again", async () => {
  const { run, digest } = await confirmedAutomation();
  expect((await catchUpRow(digest.id)).notice_session_id).toBeNull();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  const records = async () => (await db.pool.query(`SELECT stage FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_catch_up:%'`, [digest.id])).rows;
  const due = () => db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [project]);
  await due();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  const parked = await catchUpRow(digest.id);
  expect(parked).toMatchObject({ status: "active", catch_up_started_at: null, mail_recovery_after: null });
  expect(new Date(parked.catch_up_next_at).getTime()).toBeGreaterThan(Date.now());
  expect(await records()).toEqual([]);
  // A check asked for by hand meanwhile is refused alike (its request is dropped, nothing starts).
  await db.pool.query(`UPDATE gmail_digests SET run_requested_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect(await records()).toEqual([]);
  await db.pool.query(`UPDATE projects SET status='active' WHERE id=$1`, [project]);
  await due();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(await records()).toEqual([{ stage: "started" }]);
});

it("ADR 0040: a round whose Project is archived while it runs settles as a stop — nothing posted or marked done, no failure counted, nothing paused, ended or revoked, its run closed unverified — and the same mail is read again once the Project is active", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation();
  const [mail] = await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const round = await runningDelivery(digest.id);
  const { call } = await launch(run, round.run_id, hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const mailBefore = await items(digest.id);
  // Archived after the round read its mail, before it settles.
  await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [project]);
  expect(await settleAs(round.run_id, digest.session_id, "succeeded", "Checked the new mail.")).toBeNull();
  expect(await assistantMessages(round.run_id)).toEqual([]);
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [round.id])).rows[0])
    .toEqual({ status: "failed", error_code: "gmail_work_project_not_active" });
  const after = (await db.pool.query(`SELECT d.status,d.failure_count,d.last_error_code,d.retry_not_before,d.waiting_on,g.status AS consent
    FROM gmail_digests d JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [digest.id])).rows[0];
  expect(after).toEqual({ status: "active", failure_count: 0, last_error_code: null, retry_not_before: null, waiting_on: null, consent: "active" });
  // Its mail is neither done nor charged an attempt.
  expect(await items(digest.id)).toEqual(mailBefore);
  expect((await db.pool.query(`SELECT stage,outcome,failure_code FROM work_run_records WHERE item_id=$1 AND run_key=$2`, [digest.id, `gmail_delivery:${round.id}`])).rows)
    .toEqual([{ stage: "finished", outcome: "unverified", failure_code: null }]);
  expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [digest.id])).rows).toEqual([]);
  expect((await db.pool.query(`SELECT 1 FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure'`, [space])).rows).toEqual([]);
  // Active again: the next round reads the same mail.
  await releaseThread(round.run_id);
  await db.pool.query(`UPDATE projects SET status='active' WHERE id=$1`, [project]);
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=clock_timestamp(),retry_not_before=NULL WHERE id=$1`, [digest.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const next = (await db.pool.query(`SELECT id,message_ids FROM gmail_digest_deliveries WHERE digest_id=$1 AND status='running'`, [digest.id])).rows[0];
  expect(next.id).not.toBe(round.id);
  expect(next.message_ids).toContain(mail!.id);
});

it("ADR 0040: a Project rule whose offer lapses while its round runs is refused at settlement as a lost basis — nothing posted, the round fails, is counted, backs off and is routed — then waits for the offer instead of retrying, and an editor resumes it past that wait", async () => {
  const mailbox = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const first = await ownerConversation();
  await mainlineConversation();
  const rules = await import("../src/modules/sources/gmail/gmailProjectRules.js");
  const offerOf = async () => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0];
  as(owner);
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"], member_scope: "future" }));
  as(peer);
  const rule = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"] }))).digest_id as string;
  const row = async () => (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [rule])).rows[0];
  await newMail(mailbox, rule, 1);
  expect(await startGmailDigestDelivery(db.pool, config, rule)).toBe("started");
  const round = await runningDelivery(rule);
  const { call } = await launch(first.run, round.run_id, first.hostId);
  expect((await call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  // The offer expires by the clock while the round runs (no sweep has ended the rule's consent).
  const offer = (await offerOf()).id as string;
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [offer]);
  const settled = await row();
  expect(await settleAs(round.run_id, settled.session_id, "succeeded", "Checked the new mail.")).toBeNull();
  expect(await assistantMessages(round.run_id)).toEqual([]);
  const code = "gmail_work_resource_authorization_expired";
  expect((await db.pool.query(`SELECT status,error_code FROM gmail_digest_deliveries WHERE id=$1`, [round.id])).rows[0]).toEqual({ status: "failed", error_code: code });
  const failed = await row();
  expect(failed).toMatchObject({ status: "active", failure_count: 1, last_error_code: code });
  expect(new Date(failed.retry_not_before).getTime()).toBeGreaterThan(Date.now());
  expect((await db.pool.query(`SELECT stage,outcome,failure_code FROM work_run_records WHERE item_id=$1 AND run_key=$2`, [rule, `gmail_delivery:${round.id}`])).rows)
    .toEqual([{ stage: "finished", outcome: "failed", failure_code: code }]);
  expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [rule])).rows).toHaveLength(1);
  // Routed to the rule's managers, content-free.
  const routed = (await db.pool.query(`SELECT user_id,content FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' AND payload_json->>'work_id'=$2`, [space, rule])).rows;
  expect(routed.length).toBeGreaterThan(0);
  expect(JSON.stringify(routed)).not.toContain("gmail.example");
  // Past its backoff it starts nothing and waits for the offer, rather than failing again and again.
  await releaseThread(round.run_id);
  await db.pool.query(`UPDATE gmail_digests SET retry_not_before=NULL,next_run_at=clock_timestamp() WHERE id=$1`, [rule]);
  expect(await startGmailDigestDelivery(db.pool, config, rule)).not.toBe("started");
  expect(await runningDelivery(rule)).toBeUndefined();
  expect(await row()).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  // The offer is live again: an editor's resume clears the wait (it is no fault of the rule's own runs).
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [offer]);
  as(peer);
  await ok(action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: rule, status: "active" }));
  expect(await row()).toMatchObject({ status: "active", waiting_on: null, last_error_code: null, failure_count: 0 });
});

it("ADR 0040 run records of the missed-mail check: a check by hand (no mail, mail, a failed check) and the scheduled one each record their own trigger and outcome, the hand check stays requested until it finished, moves no slot and runs once", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  const slot = (await catchUpRow(digest.id)).catch_up_next_at;
  const records = async () => (await db.pool.query(`SELECT trigger_source,stage,outcome FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_catch_up:%' ORDER BY started_at,id`, [digest.id])).rows;
  const requested = async () => (await db.pool.query(`SELECT run_requested_at FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].run_requested_at;
  const askNow = () => db.pool.query(`UPDATE gmail_digests SET run_requested_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [digest.id]);

  // 1. By hand, nothing found: started as manual, finished as a real no match; the request is answered; the slot stays.
  await askNow();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect(await requested()).not.toBeNull();
  await finishCatchUp(connectionId, digest.id);
  expect(await requested()).toBeNull();
  expect((await catchUpRow(digest.id)).catch_up_next_at).toEqual(slot);
  expect(await records()).toEqual([{ trigger_source: "manual", stage: "finished", outcome: "no_match" }]);

  // 2. By hand, a check that is stopped before it finished (a failure): still requested, so the next heartbeat runs it
  // again — once — and that one finishes.
  await askNow();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await db.pool.query(`UPDATE gmail_digests SET mail_recovery_after=NULL,mail_recovery_message_ids=NULL,catch_up_started_at=NULL WHERE id=$1`, [digest.id]);
  expect(await requested()).not.toBeNull();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await finishCatchUp(connectionId, digest.id);
  expect(await requested()).toBeNull();
  // The stopped check's run is ended unanswered by the next heartbeat (never left running, never a success).
  expect((await records()).slice(1)).toEqual([{ trigger_source: "manual", stage: "finished", outcome: "unverified" }, { trigger_source: "manual", stage: "finished", outcome: "no_match" }]);

  // 3. By hand, mail found: the mail is recorded as found by the hand check and its round is started as manual; the check
  // itself proves no write (the round says what it wrote).
  await db.pool.query(`UPDATE gmail_digests SET catch_up_checked_until=now()-interval '10 minutes' WHERE id=$1`, [digest.id]);
  deliver();
  google.history.pop(); // missed by the mailbox's own sync (no history record): only the check finds it
  await askNow();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await finishCatchUp(connectionId, digest.id);
  expect((await records()).at(-1)).toEqual({ trigger_source: "manual", stage: "finished", outcome: "unverified" });
  expect((await db.pool.query(`SELECT DISTINCT found_by FROM gmail_digest_mail_items WHERE digest_id=$1`, [digest.id])).rows).toEqual([{ found_by: "manual" }]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  expect((await db.pool.query(`SELECT trigger_source FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_delivery:%'`, [digest.id])).rows).toEqual([{ trigger_source: "manual" }]);

  // 4. Its schedule: started and finished as the scheduled catch-up check.
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  await db.pool.query(`UPDATE gmail_digest_deliveries SET status='failed',finished_at=now() WHERE digest_id=$1 AND status='running'`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await finishCatchUp(connectionId, digest.id);
  expect((await records()).at(-1)).toMatchObject({ trigger_source: "catch_up", stage: "finished" });
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).getTime()).toBeGreaterThan(Date.now());

  // 5. A running hand check its owner pauses: the pause itself ends its run unanswered at once (no heartbeat needed),
  // never left running and never a success; the rule's verification is not proven by it.
  await askNow();
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect((await records()).at(-1)).toEqual({ trigger_source: "manual", stage: "started", outcome: null });
  const owner = (await db.pool.query(`SELECT owner_user_id FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].owner_user_id as string;
  const { setGmailDigestStatusIn } = await import("../src/modules/sources/gmail/gmailDigests.js");
  await withTransaction(db.pool, (tx) => setGmailDigestStatusIn(tx, { spaceId: space, userId: owner }, digest.id, "paused"));
  expect((await catchUpRow(digest.id)).catch_up_started_at).toBeNull();
  expect((await records()).at(-1)).toEqual({ trigger_source: "manual", stage: "finished", outcome: "unverified" });
  expect((await records()).filter((r: { stage: string }) => r.stage === "started")).toEqual([]);
});

it("ADR 0034 §1a: takes any rule for the missed-mail check on the owner's card, and the schedule tools draft that card, run a check once and pause", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  const WEEKDAYS = { kind: "calendar", times: ["08:00", "18:30"], weekdays: [1, 2, 3, 4, 5], timezone: "Europe/Berlin" };
  const proposalId = await scheduleCard(run, { mode: "schedule", schedule: WEEKDAYS });
  const card = await cardOf(proposalId);
  expect(card.payload_json).toMatchObject({ schedule_only: true, local_time: null, time_zone: null, catch_up_schedule: WEEKDAYS, replaces_fallback_check: null });
  expect(card.summary).toContain("on weekdays at 08:00, 18:30 (Europe/Berlin)");
  expect((await accept(proposalId)).statusCode).toBe(200);
  const row = (await db.pool.query(`SELECT local_time,time_zone,catch_up_schedule,catch_up_next_at,status FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(row).toMatchObject({ status: "active", local_time: null, time_zone: null, catch_up_schedule: WEEKDAYS });
  expect(new Date(row.catch_up_next_at).toISOString()).toBe(nextScheduleSlot(WEEKDAYS as never, new Date())!.toISOString());
  // Its only rule no longer wants the mailbox's frequent checks.
  expect((await db.pool.query(`SELECT ${gmailSyncPollWantedSql("$1")} AS wanted`, [connectionId])).rows[0].wanted).toBe(false);
  expect((await proposeGmailApplicationUpdates(db.pool, config, run, space, { fallback_check: { mode: "schedule", schedule: WEEKDAYS } } as never, randomUUID())).modelResult)
    .toMatchObject({ ok: true, already_allowed: true });
  const unified = (await listMonitoringStatus(db.pool, config, run, space, { categories: ["gmail_application_update"] } as never)).modelResult as any;
  expect(JSON.stringify(unified)).toContain("missed mail checked on weekdays at 08:00, 18:30 (Europe/Berlin)");

  // The Agent's schedule tool drafts the same owner card (nothing changes yet), here every 2 hours from its first slot.
  // The owner's next turn in the same private conversation (a running Run of it).
  const scheduleGrants = ["schedule.update", "schedule.set_status", "schedule.run_now"].map((action_id) => ({ action_id, approval_behavior: "none", side_effecting: true }));
  const runRow = (await db.pool.query(`UPDATE runs SET status='running',permission_snapshot_json=jsonb_set(COALESCE(permission_snapshot_json,'{}'::jsonb),'{tool_grants}',
      COALESCE(permission_snapshot_json->'tool_grants','[]'::jsonb)||$2::jsonb) WHERE id=$1 RETURNING *`, [run, JSON.stringify(scheduleGrants)])).rows[0];
  const tool = async (name: string, args: object) => await new CliAgentToolTransport(config).call(runRow, { name, id: randomUUID(), arguments: args }) as any;
  const drafted = await tool("schedule.update", { category: "gmail_application_update", id: digest.id, schedule: { kind: "interval", every_minutes: 120 } });
  expect(drafted.httpStatus, JSON.stringify(drafted.body)).toBe(200);
  expect(drafted.body.data).toMatchObject({ category: "gmail_application_update", status: "active", confirmation: { proposal_id: expect.any(String) } });
  expect((await db.pool.query(`SELECT catch_up_schedule FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].catch_up_schedule).toEqual(WEEKDAYS);
  expect((await accept(drafted.body.data.confirmation.proposal_id)).statusCode).toBe(200);
  const every = (await db.pool.query(`SELECT catch_up_schedule,catch_up_next_at FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(every.catch_up_schedule).toMatchObject({ kind: "interval", every_minutes: 120, anchor_at: expect.any(String) });
  const slot = new Date(every.catch_up_next_at).getTime();
  expect(slot - Date.now()).toBeGreaterThan(110 * 60_000);
  // Asked again, the same interval keeps its anchor: already in force.
  expect((await tool("schedule.update", { category: "gmail_application_update", id: digest.id, schedule: { kind: "interval", every_minutes: 120 } })).body.data.confirmation).toBeUndefined();

  // Run once now: a check starts at the heartbeat; the rule's next slot stays where it was.
  const now = await tool("schedule.run_now", { category: "gmail_application_update", id: digest.id });
  expect(now.httpStatus, JSON.stringify(now.body)).toBe(200);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  const started = await catchUpRow(digest.id);
  expect(started.catch_up_started_at).not.toBeNull();
  expect(new Date(started.catch_up_next_at).getTime()).toBe(slot);
  await finishCatchUp(connectionId, digest.id);

  // Pause and resume through the tools: the owner's own pause, and the shared rule's resume under its live consent.
  expect((await tool("schedule.set_status", { category: "gmail_application_update", id: digest.id, status: "paused" })).body.data).toMatchObject({ status: "paused", next_run_at: null });
  expect((await catchUpRow(digest.id))).toMatchObject({ status: "paused", catch_up_next_at: null });
  const resumed = await tool("schedule.set_status", { category: "gmail_application_update", id: digest.id, status: "active" });
  expect(resumed.httpStatus, JSON.stringify(resumed.body)).toBe(200);
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).getTime()).toBeGreaterThan(Date.now());

  // A rule whose end has passed: its last due check runs, then nothing is due and the mailbox is not switched back to
  // frequent checks by itself (push and the watch's own schedule go on); the owner's status says so.
  const wanted = async () => (await db.pool.query(`SELECT ${gmailSyncPollWantedSql("$1")} AS wanted`, [connectionId])).rows[0].wanted;
  const ending = { kind: "interval", every_minutes: 120, anchor_at: new Date(Date.now() - 3 * 3_600_000).toISOString(), ends_at: new Date(Date.now() - 60_000).toISOString() };
  await db.pool.query(`UPDATE gmail_digests SET catch_up_schedule=$2::jsonb,catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id, JSON.stringify(ending)]);
  expect(await wanted()).toBe(false);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "active", catch_up_next_at: null, catch_up_started_at: expect.anything() });
  expect(await wanted()).toBe(false);
  await finishCatchUp(connectionId, digest.id);
  expect(await wanted()).toBe(false);
  expect(applicationCatchUpStatus((await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0])?.description).toMatch(/no further check: new mail still triggers it \(push\)/);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  // The mailbox is still synced on its watch's own schedule (an idle wait, not never).
  expect((await syncRow(connectionId)).next_poll_at).not.toBeNull();

  // One check at a later time (not a check now): drafted on the owner's card, due at its time only.
  const at = new Date(Math.ceil((Date.now() + 3 * 3_600_000) / 60_000) * 60_000).toISOString();
  const single = await tool("schedule.update", { category: "gmail_application_update", id: digest.id, schedule: { kind: "once", at } });
  expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
  const singleCard = await cardOf(single.body.data.confirmation.proposal_id);
  expect(singleCard.summary).toContain("After its last catch-up check no further one runs");
  expect((await accept(single.body.data.confirmation.proposal_id)).statusCode).toBe(200);
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).toISOString()).toBe(at);
  expect(await wanted()).toBe(false);
  // A check now runs now and leaves the one at its time.
  expect((await tool("schedule.run_now", { category: "gmail_application_update", id: digest.id })).httpStatus).toBe(200);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).toISOString()).toBe(at);
  // Its time comes (moved here to just now) while that check still runs: the last slot waits for it, it is not absorbed.
  const due = new Date(Date.now() - 1000).toISOString();
  await db.pool.query(`UPDATE gmail_digests SET catch_up_schedule=jsonb_set(catch_up_schedule,'{at}',to_jsonb($2::text)),catch_up_next_at=$2::timestamptz WHERE id=$1`, [digest.id, due]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).getTime()).toBeGreaterThan(Date.now());
  await finishCatchUp(connectionId, digest.id);
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=$2 WHERE id=$1`, [digest.id, due]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "active", catch_up_next_at: null, catch_up_started_at: expect.anything() });
  await finishCatchUp(connectionId, digest.id);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect(await wanted()).toBe(false);
});

it("ADR 0034 §1a: changes only the missed-mail schedule on the owner's card, effective on acceptance, without pausing or touching anything else", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  const before = await catchUpRow(digest.id);
  const proposalId = await scheduleCard(run, DAILY);
  const card = await cardOf(proposalId);
  expect(card.payload_json).toMatchObject({ schedule_only: true, replaces_digest_id: digest.id, replaces_fallback_check: null, local_time: "21:30", time_zone: "Asia/Shanghai",
    agent_id: digest.agent_id, effects: digest.effects });
  // The card shows what actually happens, also without push, and that nothing changes until it is accepted.
  expect(card.summary).toContain("once a day at 21:30 (Asia/Shanghai)");
  expect(card.summary).toContain("Without a working push");
  expect(card.summary).toContain("Until you accept, it keeps its current schedule");
  expect(card.summary).toContain("never promised as real time");
  // Drafting changes nothing: the automation keeps running on its frequent checks.
  expect(await catchUpRow(digest.id)).toEqual(before);
  // No Agent and model choice on a schedule-only card: the owner accepts the revision it shows.
  const options = await app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.execution_options?input=${encodeURIComponent(JSON.stringify({ proposal_id: proposalId }))}` });
  expect(options.statusCode, options.body).toBe(200);
  expect(options.json().data).toMatchObject({ applies: false, card_revision: expect.any(String) });
  // Another card drafted against the same schedule is outdated once this one is accepted.
  const stale = await scheduleCard(run, { mode: "daily", local_time: "07:00", time_zone: "Asia/Shanghai" });
  const res = await accept(proposalId);
  expect(res.statusCode, res.body).toBe(200);
  const after = await catchUpRow(digest.id);
  expect(after).toMatchObject({ status: "active", proposal_id: before.proposal_id, grant_id: before.grant_id, agent_id: before.agent_id,
    covered_until: before.covered_until, notice_session_id: before.notice_session_id, local_time: "21:30", time_zone: "Asia/Shanghai", catch_up_started_at: null });
  // Next 21:30 in Shanghai (UTC+8, no daylight saving) is 13:30 UTC, within the next day.
  const next = new Date(after.catch_up_next_at);
  expect(next.getUTCHours() * 60 + next.getUTCMinutes()).toBe(13 * 60 + 30);
  expect(next.getTime() - Date.now()).toBeGreaterThan(0);
  expect(next.getTime() - Date.now()).toBeLessThanOrEqual(86_400_000);
  const refused = await accept(stale);
  expect(refused.statusCode, refused.body).toBe(409);
  expect(refused.json().error.metadata.code).toBe("gmail_digest_changed");
  expect((await catchUpRow(digest.id)).local_time).toBe("21:30");
  // Asking again for what is in force drafts nothing.
  expect((await proposeGmailApplicationUpdates(db.pool, config, run, space, { fallback_check: DAILY }, randomUUID())).modelResult)
    .toMatchObject({ ok: true, already_allowed: true });

  // Its owner's views: the setting and the next daily check where only they read; Agents are told never to pause for this.
  const listed = (await listGmailApplicationUpdates(db.pool, config, run, space)).modelResult as any;
  expect(listed.automations[0]).toMatchObject({ monitoring: { daily_check: { local_time: "21:30", time_zone: "Asia/Shanghai" } },
    catch_up: { local_time: "21:30", time_zone: "Asia/Shanghai", next_at: next.toISOString(), last_at: null, running: false, partial: false } });
  const status = (await gmailMonitoringStatus(db.pool, config, run, space)).modelResult as any;
  expect(status.application_updates[0].catch_up).toMatchObject({ next_at: next.toISOString() });
  expect(status.next_step).toContain("Never pause it for that");
  const unified = (await listMonitoringStatus(db.pool, config, run, space, { categories: ["gmail_application_update"] } as never)).modelResult as any;
  expect(JSON.stringify(unified)).toContain("missed mail checked daily at 21:30 (Asia/Shanghai)");

  // The mailbox, whose only rule now checks daily, has no frequent check (push is not set up here: new mail waits for the
  // daily check, and the status says so instead of promising an interval).
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  expect(new Date((await syncRow(connectionId)).next_poll_at).getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
  const fresh = ((await gmailMonitoringStatus(db.pool, config, run, space)).modelResult as any).mailboxes[0];
  expect(fresh).toMatchObject({ daily_only: true, check_interval_seconds: null });
  expect(fresh.explanation).toContain("no check every few minutes");
  // Another rule of the mailbox keeps its frequent checks: nothing it watches is checked less often.
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [randomUUID(), space, owner, connectionId]);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  expect(new Date((await syncRow(connectionId)).next_poll_at).getTime() - Date.now()).toBeLessThan(10 * 60_000);
  const shared = ((await gmailMonitoringStatus(db.pool, config, run, space)).modelResult as any);
  expect(shared.mailboxes[0]).toMatchObject({ check_interval_seconds: 180 });
  expect(shared.mailboxes[0].daily_only).toBeUndefined();

  // Back to the frequent checks on another card: the daily check ends at once.
  const back = await scheduleCard(run, { mode: "frequent" });
  expect((await cardOf(back)).summary).toContain("every few minutes");
  expect((await accept(back)).statusCode).toBe(200);
  expect(await catchUpRow(digest.id)).toMatchObject({ local_time: null, time_zone: null, catch_up_next_at: null, status: "active", proposal_id: before.proposal_id });
});

it("ADR 0034 §1a: a paused rule's schedule changes but it stays paused; resuming starts the daily check from the resume, and a declined card changes nothing", async () => {
  const { run, digest } = await confirmedAutomation();
  expect((await setGmailApplicationUpdatesStatus(db.pool, run, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true });
  const declined = await scheduleCard(run, DAILY);
  expect((await cardOf(declined)).summary).toContain("it stays paused");
  const rejected = await app.inject({ method: "POST", url: `/api/v1/proposals/${declined}/reject`, headers: { "idempotency-key": randomUUID() }, payload: {} });
  expect(rejected.statusCode, rejected.body).toBe(200);
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "paused", local_time: null });
  const proposalId = await scheduleCard(run, DAILY);
  expect((await accept(proposalId)).statusCode).toBe(200);
  const paused = await catchUpRow(digest.id);
  expect(paused).toMatchObject({ status: "paused", local_time: "21:30", catch_up_next_at: null, mail_recovery_after: null });
  // Nothing is checked for a paused rule, whatever its slot says.
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 minute' WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=NULL WHERE id=$1`, [digest.id]);
  // The owner's resume (or a Project editor's, for a shared rule) restarts coverage, and the daily check with it.
  await withTransaction(db.pool, (tx) => resumeApplicationDigestIn(tx, { spaceId: space, userId: owner }, digest.id));
  const resumed = await catchUpRow(digest.id);
  expect(resumed.status).toBe("active");
  expect(new Date(resumed.catch_up_checked_until).getTime()).toBe(new Date(resumed.covered_until).getTime());
  expect(new Date(resumed.catch_up_next_at).getTime()).toBeGreaterThan(Date.now());
  // The paused period has its own safe path: the status says so rather than reaching back into it.
  await db.pool.query(`UPDATE gmail_digests SET status='paused' WHERE id=$1`, [digest.id]);
  const status = (await gmailMonitoringStatus(db.pool, config, run, space)).modelResult as any;
  expect(status.application_updates[0].explanation).toContain("one-time backfill");
});

it("ADR 0034 §1a: the daily check finds mail the new-mail trigger missed, records it once for the ordinary delivery, and never reads recorded mail again", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  // The mailbox's cursor is in place (its first check), so later mail comes from its history.
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds',catch_up_checked_until=now()-interval '60 seconds' WHERE id=$1`, [digest.id]);
  const base = Math.floor(Date.now() / 1000) * 1000 - 50_000;
  // Before the coverage start: never recorded. A message whose notification and history record were lost: found only by
  // the daily check. One the mailbox's own increment sees: recorded once, not read again by the check.
  const before = deliver({ at: base - 60_000 });
  google.history.pop();
  const missed = deliver({ at: base });
  google.history.pop();
  const seen = deliver({ at: base + 1000 });
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  expect((await items(digest.id)).map((row) => row.google_message_id)).toEqual([seen.id]);

  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  const started = await catchUpRow(digest.id);
  expect(started).toMatchObject({ catch_up_started_at: expect.any(Date), mail_recovery_after: expect.any(Date) });
  expect(new Date(started.catch_up_next_at).getTime()).toBeGreaterThan(Date.now());
  // Shown as the daily check running, never as a recovery from failed deliveries.
  const own = (await app.inject({ method: "GET", url: "/api/v1/sources/gmail/digests" })).json().digests[0];
  expect(own.catch_up).toMatchObject({ running: true });
  expect(own.mail_recovery).toBeUndefined();
  google.calls.length = 0;
  await finishCatchUp(connectionId, digest.id);
  expect((await items(digest.id)).map((row) => [row.google_message_id, row.status])).toEqual([[missed.id, "pending"], [seen.id, "pending"]]);
  expect(await catchUpRow(digest.id)).toMatchObject({ catch_up_last_found: 1, catch_up_partial: false, catch_up_last_at: expect.any(Date), mail_recovery_after: null });
  // The dated listing and one header read for the missed message only.
  const reads = google.calls.filter((call) => /\/messages\/[0-9a-f]+/.test(call.url)).map((call) => /\/messages\/([0-9a-f]+)/.exec(call.url)![1]);
  expect(reads).not.toContain(seen.id);
  expect(reads).not.toContain(before.id);
  expect(google.calls.some((call) => call.url.includes("maxResults=100"))).toBe(true);
  const finished = await catchUpRow(digest.id);
  expect(finished.catch_up_checked_until).toEqual(started.catch_up_started_at);

  // The next day's check overlaps the last window, finds everything already recorded and reads no message again.
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  google.calls.length = 0;
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await finishCatchUp(connectionId, digest.id);
  expect(google.calls.filter((call) => /\/messages\/[0-9a-f]+/.test(call.url))).toEqual([]);
  expect(await catchUpRow(digest.id)).toMatchObject({ catch_up_last_found: 0 });
  expect((await items(digest.id))).toHaveLength(2);
  // The ordinary delivery takes the recorded mail as any other new mail.
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
});

it("ADR 0034 §1a: a slot missed while offline runs once and reaches back to the last finished check; a gap past the bound is partial; an ended consent never scans", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  // Offline for three days: one check, from where the last one finished (with its overlap), not three.
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '4 days',catch_up_checked_until=now()-interval '3 days',
      catch_up_next_at=now()-interval '3 days' WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  const started = await catchUpRow(digest.id);
  expect(Math.abs(new Date(started.mail_recovery_after).getTime() - (Date.now() - 3 * 86_400_000 - 10 * 60_000))).toBeLessThan(60_000);
  const slot = new Date(started.catch_up_next_at);
  expect(slot.getTime()).toBeGreaterThan(Date.now());
  expect(slot.getTime() - Date.now()).toBeLessThanOrEqual(86_400_000);
  await finishCatchUp(connectionId, digest.id);
  expect((await catchUpRow(digest.id)).catch_up_partial).toBe(false);
  // A window older than the scan's bound is checked as far as it reaches and said to be partial.
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '10 days',catch_up_checked_until=now()-interval '10 days',catch_up_next_at=now() WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  await finishCatchUp(connectionId, digest.id);
  expect(await catchUpRow(digest.id)).toMatchObject({ catch_up_partial: true });
  const listed = (await listGmailApplicationUpdates(db.pool, config, run, space)).modelResult as any;
  expect(listed.automations[0].catch_up).toMatchObject({ partial: true });
  // Consent withdrawn: the slot moves on, nothing is asked of Google, and the rule's own start ends it as before.
  await db.pool.query(`UPDATE plugin_data_grants SET status='revoked',revoked_at=now() WHERE id=$1`, [digest.grant_id]);
  await db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()-interval '1 second' WHERE id=$1`, [digest.id]);
  google.calls.length = 0;
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect(await catchUpRow(digest.id)).toMatchObject({ catch_up_started_at: null, mail_recovery_after: null });
  expect(new Date((await catchUpRow(digest.id)).catch_up_next_at).getTime()).toBeGreaterThan(Date.now());
  expect(google.calls).toEqual([]);
  // The local time is kept across daylight-saving changes (the Automations cron evaluator in the owner's time zone).
  expect(nextGmailDigestSlot("09:00", "America/New_York", new Date("2026-03-07T15:00:00Z")).toISOString()).toBe("2026-03-08T13:00:00.000Z");
  expect(nextGmailDigestSlot("09:00", "America/New_York", new Date("2026-03-06T15:00:00Z")).toISOString()).toBe("2026-03-07T14:00:00.000Z");
});

it("ADR 0034 §1a: the combined card and a full card carry the schedule; acceptance applies it with the rest in one transaction", async () => {
  const { run, digest } = await confirmedAutomation();
  // Combined card: only the schedule changes, so its application part is schedule-only and needs no Agent choice.
  const combined = await proposeGmailSetup(db.pool, config, run, space, { application_updates: { fallback_check: DAILY } }, randomUUID());
  expect(combined.modelResult, JSON.stringify(combined.modelResult)).toMatchObject({ ok: true });
  const part = (await cardOf(combined.modelResult.proposal_id)).payload_json.parts[0];
  expect(part).toMatchObject({ schedule_only: true, local_time: "21:30", replaces_digest_id: digest.id });
  const combinedAccepted = await accept(String(combined.modelResult.proposal_id));
  expect(combinedAccepted.statusCode, combinedAccepted.body).toBe(200);
  expect(await catchUpRow(digest.id)).toMatchObject({ local_time: "21:30", status: "active", proposal_id: digest.proposal_id });
  // A full card (another Agent choice) keeps the daily schedule it does not mention, and changes it when asked.
  const full = await proposeGmailApplicationUpdates(db.pool, config, run, space, { change_execution: true }, randomUUID());
  const fullCard = await cardOf(full.modelResult.proposal_id);
  expect(fullCard.payload_json).toMatchObject({ local_time: "21:30", time_zone: "Asia/Shanghai", replaces_fallback_check: { local_time: "21:30", time_zone: "Asia/Shanghai" } });
  expect(fullCard.payload_json.schedule_only).toBeUndefined();
  expect(fullCard.summary).toContain("once a day at 21:30 (Asia/Shanghai)");
  const changed = await proposeGmailApplicationUpdates(db.pool, config, run, space, { change_execution: true, fallback_check: { mode: "daily", local_time: "08:15", time_zone: "Europe/Berlin" } }, randomUUID());
  expect((await accept(String(changed.modelResult.proposal_id))).statusCode).toBe(200);
  const after = await catchUpRow(digest.id);
  expect(after).toMatchObject({ local_time: "08:15", time_zone: "Europe/Berlin", status: "active" });
  expect(after.proposal_id).toBe(changed.modelResult.proposal_id);
  // The earlier full card was drafted against another schedule and another version: refused, nothing changes.
  expect((await accept(String(full.modelResult.proposal_id))).statusCode).toBe(409);
  expect((await catchUpRow(digest.id)).local_time).toBe("08:15");
  // An unknown time zone is never drafted.
  expect((await proposeGmailApplicationUpdates(db.pool, config, run, space, { fallback_check: { mode: "daily", local_time: "08:00", time_zone: "Mars/Olympus" } }, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_time_zone_invalid" });
});

// ---------------------------------------------------------------------------------------------------------------------
// Review of ADR 0034 §1a (one regression per finding).
// ---------------------------------------------------------------------------------------------------------------------

it("ADR 0034 §1a review: a daily-only mailbox low on the day's quota keeps a day-long schedule but no day-long floor, so a push still wakes it", async () => {
  const { connectionId, run } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  // Most of the day's sync quota is used.
  const reset = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
  await db.pool.query(`INSERT INTO source_request_quota_state (group_key,windows_json) VALUES ($1,jsonb_build_object('day',jsonb_build_object('limit',1500,'used',1400,'reset',$2::bigint)))
    ON CONFLICT (group_key) DO UPDATE SET windows_json=EXCLUDED.windows_json`, [gmailSyncQuotaKey("1001"), reset]);
  await db.pool.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=NULL,quota_hold=NULL WHERE gmail_connection_id=$1`, [connectionId]);
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  const paced = (await db.pool.query(`SELECT next_poll_at,retry_not_before,quota_hold FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
  // The next scheduled check stays about a day away; the floor that also holds pushes is the day's pace only.
  expect(new Date(paced.next_poll_at).getTime() - Date.now()).toBeGreaterThan(23 * 3_600_000);
  expect(paced.quota_hold).toBe("day");
  const floor = new Date(paced.retry_not_before).getTime();
  expect(floor - Date.now()).toBeLessThanOrEqual(30 * 60_000);
  expect(floor).toBeLessThanOrEqual(reset);
  // Once that floor passed, a push (or a daily check, or a rule wanting frequent checks again) queues a sync at once.
  await db.pool.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=now()-interval '1 second' WHERE gmail_connection_id=$1`, [connectionId]);
  await db.pool.query(`DELETE FROM jobs`);
  expect(await withTransaction(db.pool, (tx) => requestGmailMailboxSync(tx, connectionId, "monitor"))).toBe(true);
});

it("ADR 0034 §1a review: a card adding selected mail to the running automation also applies its schedule, in one transaction, keeping its permission and the delivery in flight", async () => {
  const { connectionId, run, hostId, digest, session } = await confirmedAutomation();
  const generation = (await db.pool.query("SELECT generation FROM gmail_connections WHERE id=$1", [connectionId])).rows[0].generation;
  const { PluginDataGrantRepository } = await import("../src/modules/plugins/dataGrantRepository.js");
  await new PluginDataGrantRepository(db.pool, config).createCoreProjectConsent({ spaceId: space, userId: owner },
    { consentId: "core:gmail", projectId: project, connectionId, generation, purpose: "on_demand_read" });
  const read = "source.gmail.mail.read", propose = "source.gmail.application_updates.propose";
  const turn = await memberTurn(run, owner, session, [read, propose]);
  const launchId = randomUUID();
  await db.pool.query("UPDATE run_attempts SET launch_id=$2 WHERE run_id=$1", [turn.id, launchId]);
  const transport = new CliAgentToolTransport(config, { actionEventSink: async () => {} });
  const invoke = async (name: string, args: Record<string, unknown>) =>
    transport.call(await loadRunRow(turn.id), { id: randomUUID(), name, arguments: args }, undefined, { launchId, startedAt: Date.now() });
  const earlier = deliver({ at: Date.now() - 2 * 86_400_000 });
  expect((await invoke(read, { query: "application", prepare_application_backfill: true }) as OperationToolResponse).httpStatus).toBe(200);
  const draft = await invoke(propose, { backfill_read_mail: true, fallback_check: DAILY, digest_id: digest.id }) as { proposal_id?: string };
  expect(draft, JSON.stringify(draft)).toHaveProperty("proposal_id");
  const card = await cardOf(draft.proposal_id);
  expect(card.payload_json).toMatchObject({ local_time: "21:30", time_zone: "Asia/Shanghai", replaces_fallback_check: null, replaces_schedule_revision: 0, backfill: { message_count: 1 } });
  expect(card.payload_json.schedule_only).toBeUndefined();
  // A delivery of the current rule is in flight when the owner accepts.
  await newMail(connectionId, digest.id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
  const ongoing = await runningDelivery(digest.id);
  expect(ongoing).toBeDefined();
  void hostId;
  const accepted = await accept(draft.proposal_id!);
  expect(accepted.statusCode, accepted.body).toBe(200);
  // Both halves took effect: the selected mail waits for a round, and the schedule is daily now.
  expect((await items(digest.id)).map((row) => row.google_message_id)).toContain(earlier.id);
  const after = (await db.pool.query(`SELECT proposal_id,grant_id,local_time,time_zone,catch_up_next_at,schedule_revision FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  expect(after).toMatchObject({ proposal_id: digest.proposal_id, grant_id: digest.grant_id, local_time: "21:30", time_zone: "Asia/Shanghai", schedule_revision: 1 });
  expect(after.catch_up_next_at).not.toBeNull();
  // The delivery in flight was not superseded.
  expect((await runningDelivery(digest.id))?.id).toBe(ongoing.id);
});

it("ADR 0034 §1a review: a combined card asking for the schedule a paused or differently delivered automation already has keeps every other part, never resumes or moves it, and never calls it in force", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  expect((await setGmailApplicationUpdatesStatus(db.pool, run, space, { digest_id: digest.id, status: "paused" }, config)).modelResult).toMatchObject({ ok: true });
  const before = await catchUpRow(digest.id);
  // Paused, same schedule, with on-demand reading: the card still carries the reading.
  const withRead = await proposeGmailSetup(db.pool, config, run, space, { read: true, application_updates: { fallback_check: DAILY } }, randomUUID());
  expect(withRead.modelResult, JSON.stringify(withRead.modelResult)).toMatchObject({ ok: true, proposal_id: expect.any(String), not_changed: [expect.stringContaining("stay paused")] });
  const card = await cardOf(withRead.modelResult.proposal_id);
  expect(card.payload_json).toMatchObject({ on_demand_read: true, parts: [], reused: [] });
  expect(card.summary).toContain("stay paused");
  expect((await accept(String(withRead.modelResult.proposal_id))).statusCode).toBe(200);
  expect(await catchUpRow(digest.id)).toEqual(before);
  expect((await db.pool.query(`SELECT 1 FROM plugin_data_grants WHERE connection_id=$1 AND purpose='on_demand_read' AND status='active'`, [connectionId])).rows).toHaveLength(1);
  // Only the automation asked for: nothing to confirm, said plainly — never "already allowed, use it directly".
  const alone = await proposeGmailSetup(db.pool, config, run, space, { application_updates: { fallback_check: DAILY } }, randomUUID());
  expect(alone.modelResult).toMatchObject({ ok: true, not_changed: [expect.stringContaining("stay paused")] });
  expect(alone.modelResult).not.toHaveProperty("proposal_id");
  expect(String(alone.modelResult.next_step)).not.toContain("Use it directly");
  // Paused, another schedule: a schedule-only part beside the summary; it stays paused once accepted.
  const other = await proposeGmailSetup(db.pool, config, run, space, { rule_digest: true, application_updates: { fallback_check: { mode: "daily", local_time: "07:00", time_zone: "Asia/Shanghai" } } }, randomUUID());
  expect(other.modelResult, JSON.stringify(other.modelResult)).toMatchObject({ ok: true });
  const parts = (await cardOf(other.modelResult.proposal_id)).payload_json.parts;
  expect(parts.map((part: { kind: string }) => part.kind).sort()).toEqual(["application", "rule"]);
  expect(parts.find((part: { kind: string }) => part.kind === "application")).toMatchObject({ schedule_only: true, local_time: "07:00" });
  const otherAccepted = await accept(String(other.modelResult.proposal_id));
  expect(otherAccepted.statusCode, otherAccepted.body).toBe(200);
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "paused", local_time: "07:00", proposal_id: before.proposal_id, grant_id: before.grant_id, notice_session_id: before.notice_session_id });
  // Active again, but asked from a Room: the same schedule changes nothing and moves no results into the Room.
  await withTransaction(db.pool, (tx) => resumeApplicationDigestIn(tx, { spaceId: space, userId: owner }, digest.id));
  const room = await ownerRoomTurn(run, (await db.pool.query(`SELECT session_id FROM runs WHERE id=$1`, [run])).rows[0].session_id, [owner, peer]);
  const fromRoom = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, application_updates: { fallback_check: { mode: "daily", local_time: "07:00", time_zone: "Asia/Shanghai" } } }, randomUUID());
  // Reading is already allowed (the card above), so nothing at all needs confirming: no card, and no destination moved.
  expect(fromRoom.modelResult, JSON.stringify(fromRoom.modelResult)).toMatchObject({ ok: true, already_allowed: ["read"], not_changed: [expect.stringContaining("nothing else of them changes")] });
  expect(fromRoom.modelResult).not.toHaveProperty("proposal_id");
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "active", notice_session_id: before.notice_session_id, proposal_id: before.proposal_id });
});

it("ADR 0034 §1a review: a card drafted against a schedule is refused after A → B → A, for schedule-only and full cards alike", async () => {
  const { run, digest } = await confirmedAutomation();
  // Both drafted while the schedule is the frequent default (A).
  const stale = await scheduleCard(run, { mode: "daily", local_time: "07:00", time_zone: "Asia/Shanghai" });
  const staleFull = (await proposeGmailApplicationUpdates(db.pool, config, run, space, { change_execution: true }, randomUUID())).modelResult.proposal_id;
  expect((await cardOf(stale)).payload_json).toMatchObject({ replaces_fallback_check: null, replaces_schedule_revision: 0 });
  // A → B → A.
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  expect((await accept(await scheduleCard(run, { mode: "frequent" }))).statusCode).toBe(200);
  expect(await catchUpRow(digest.id)).toMatchObject({ local_time: null, proposal_id: digest.proposal_id });
  for (const id of [stale, String(staleFull)]) {
    const refused = await accept(id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json().error.metadata.code).toBe("gmail_digest_changed");
  }
  expect(await catchUpRow(digest.id)).toMatchObject({ local_time: null, proposal_id: digest.proposal_id });
  // A card drafted now is accepted.
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  expect((await db.pool.query(`SELECT schedule_revision FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0].schedule_revision).toBe(3);
});

it("ADR 0034 §1a review: pausing by itself or losing its permission ends a daily check in progress and its next slot, and leaves the owner's own recovery alone", async () => {
  const { connectionId, run, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  expect((await catchUpRow(digest.id)).catch_up_next_at).not.toBeNull();
  // Its launch needs a new card: it pauses by itself at its next round, without a next daily slot.
  await newMail(connectionId, digest.id, 1);
  await db.pool.query(`UPDATE gmail_digests SET runtime_binding=runtime_binding-'conversation_launch',next_run_at=NULL WHERE id=$1`, [digest.id]);
  expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("waiting");
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "paused", catch_up_next_at: null, catch_up_started_at: null, local_time: "21:30" });
  // The same columns, on a check in progress and on the owner's own recovery scan of failed deliveries.
  const { GMAIL_CATCH_UP_STOP_SET } = await import("../src/modules/sources/gmail/gmailApplicationCatchUp.js");
  await db.pool.query(`UPDATE gmail_digests SET status='active',catch_up_next_at=now()+interval '1 day',catch_up_started_at=now(),mail_recovery_after=now()-interval '1 hour',mail_recovery_message_ids='["a"]'::jsonb WHERE id=$1`, [digest.id]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',${GMAIL_CATCH_UP_STOP_SET} WHERE id=$1`, [digest.id]);
  expect(await catchUpRow(digest.id)).toMatchObject({ catch_up_next_at: null, catch_up_started_at: null, mail_recovery_after: null });
  await db.pool.query(`UPDATE gmail_digests SET status='active',catch_up_next_at=now()+interval '1 day',catch_up_started_at=NULL,mail_recovery_after=now()-interval '1 hour' WHERE id=$1`, [digest.id]);
  await db.pool.query(`UPDATE gmail_digests SET status='paused',${GMAIL_CATCH_UP_STOP_SET} WHERE id=$1`, [digest.id]);
  const owners = await catchUpRow(digest.id);
  expect(owners).toMatchObject({ catch_up_next_at: null, catch_up_started_at: null });
  expect(owners.mail_recovery_after).not.toBeNull();
  // Its permission revoked while a daily check runs: it ends, and nothing of the check is left to start or continue.
  await db.pool.query(`UPDATE gmail_digests SET status='active',catch_up_next_at=now()-interval '1 minute',mail_recovery_after=NULL,mail_recovery_message_ids=NULL WHERE id=$1`, [digest.id]);
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  expect((await catchUpRow(digest.id)).catch_up_started_at).not.toBeNull();
  const { endGmailAgentReadGrants } = await import("../src/modules/sources/gmail/gmailGrantRevocation.js");
  await withTransaction(db.pool, (tx) => endGmailAgentReadGrants(tx, { spaceId: space, ownerUserId: owner, connectionId, projectId: project, ownerStopped: true }));
  expect(await catchUpRow(digest.id)).toMatchObject({ status: "ended", catch_up_next_at: null, catch_up_started_at: null, mail_recovery_after: null });
});

// ---------------------------------------------------------------------------------------------------------------------
// Second review of ADR 0034 §1a (one regression per finding).
// ---------------------------------------------------------------------------------------------------------------------

it("ADR 0034 §1a review 2: a delivery settlement that pauses the automation by itself — repeated failures, a read limit, repeated model fallbacks — stops its daily check; one that does not pause leaves it, and the owner's own recovery is kept", async () => {
  const { connectionId, run, hostId, digest } = await confirmedAutomation(["interview"]);
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  const state = async () => (await db.pool.query(`SELECT status,failure_count,last_error_code,local_time,catch_up_next_at,catch_up_started_at,mail_recovery_after,mail_recovery_message_ids
    FROM gmail_digests WHERE id=$1`, [digest.id])).rows[0];
  /** A round of the automation started from a clean slate, `failures` consecutive failures behind it. */
  const round = async (failures: number) => {
    await db.pool.query(`UPDATE gmail_digests SET status='active',failure_count=$2,last_error_code=NULL,next_run_at=NULL,retry_not_before=NULL,
      catch_up_next_at=NULL,catch_up_started_at=NULL,mail_recovery_after=NULL,mail_recovery_message_ids=NULL WHERE id=$1`, [digest.id, failures]);
    expect(await startGmailDigestDelivery(db.pool, config, digest.id)).toBe("started");
    const started = await runningDelivery(digest.id);
    return { ...started, launched: await launch(run, started.run_id, hostId) };
  };
  /** While the round runs: a daily check in progress (`check`), or only the owner's own recovery of failed deliveries. */
  const arm = (check: boolean) => db.pool.query(`UPDATE gmail_digests SET catch_up_next_at=now()+interval '1 day',catch_up_started_at=CASE WHEN $2 THEN now() ELSE NULL END,
    mail_recovery_after=now()-interval '1 hour',mail_recovery_message_ids='["recovering"]'::jsonb WHERE id=$1`, [digest.id, check]);
  const untouched = (row: Record<string, unknown>, check: boolean) => {
    expect(row).toMatchObject({ status: "active", local_time: "21:30", mail_recovery_message_ids: ["recovering"] });
    expect(row.catch_up_next_at).not.toBeNull();
    expect(row.mail_recovery_after).not.toBeNull();
    expect(row.catch_up_started_at === null).toBe(!check);
  };
  await newMail(connectionId, digest.id, 1);

  // A failed Run that does not pause: the daily check, its next slot and the recovery window stay exactly as they were.
  let delivery = await round(0);
  await arm(true);
  expect(await settleAs(delivery.run_id, digest.session_id, "failed", null)).toBeNull();
  await releaseThread(delivery.run_id);
  const kept = await state();
  untouched(kept, true);
  expect(kept).toMatchObject({ failure_count: 1, last_error_code: "gmail_digest_run_failed" });
  // The third failure in a row pauses it, and stops the daily check in progress with its recovery window and next slot.
  delivery = await round(2);
  await arm(true);
  expect(await settleAs(delivery.run_id, digest.session_id, "failed", null)).toBeNull();
  await releaseThread(delivery.run_id);
  expect(await state()).toMatchObject({ status: "paused", failure_count: 3, local_time: "21:30",
    catch_up_next_at: null, catch_up_started_at: null, mail_recovery_after: null, mail_recovery_message_ids: null });

  // A window over the read limit pauses at once: the daily check stops; the owner's own recovery (no check running) stays.
  delivery = await round(0);
  await arm(false);
  await db.pool.query(`UPDATE gmail_digest_deliveries SET error_code='gmail_digest_read_limit' WHERE id=$1`, [delivery.id]);
  expect(await settleAs(delivery.run_id, digest.session_id, "succeeded", "done")).toBeNull();
  await releaseThread(delivery.run_id);
  const limited = await state();
  expect(limited).toMatchObject({ status: "paused", last_error_code: "gmail_digest_read_limit", catch_up_next_at: null, catch_up_started_at: null,
    mail_recovery_message_ids: ["recovering"] });
  expect(limited.mail_recovery_after).not.toBeNull();

  // A reported model fallback that does not pause leaves everything; the third in a row pauses and stops the check.
  delivery = await round(0);
  await delivery.launched.fallBack();
  await arm(true);
  expect((await settleAs(delivery.run_id, digest.session_id, "succeeded", "done"))?.content).toContain("reads those messages once more");
  await releaseThread(delivery.run_id);
  const once = await state();
  untouched(once, true);
  expect(once).toMatchObject({ failure_count: 1, last_error_code: "gmail_digest_model_fallback" });
  delivery = await round(2);
  await delivery.launched.fallBack();
  await arm(true);
  expect((await settleAs(delivery.run_id, digest.session_id, "succeeded", "done"))?.content).toContain("the automation is paused");
  await releaseThread(delivery.run_id);
  expect(await state()).toMatchObject({ status: "paused", failure_count: 3, last_error_code: "gmail_digest_model_fallback", local_time: "21:30",
    catch_up_next_at: null, catch_up_started_at: null, mail_recovery_after: null, mail_recovery_message_ids: null });
});

it("ADR 0034 §1a review 2: a combined card adding reading from a Room or the mainline names who reads the answers, also beside a kept or schedule-only automation, and says it once", async () => {
  const { run, session, digest } = await confirmedAutomation();
  expect((await accept(await scheduleCard(run, DAILY))).statusCode).toBe(200);
  const occurrences = (text: string, part: string) => text.split(part).length - 1;
  // Room, the same schedule: the automation is kept as it is, and reading is new.
  const room = await ownerRoomTurn(run, session, [owner, peer]);
  const kept = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, application_updates: { fallback_check: DAILY } }, randomUUID());
  expect(kept.modelResult, JSON.stringify(kept.modelResult)).toMatchObject({ ok: true, not_changed: [expect.stringContaining("nothing else of them changes")] });
  const keptCard = await cardOf(kept.modelResult.proposal_id);
  expect(keptCard.payload_json).toMatchObject({ on_demand_read: true, parts: [], audience: { kind: "room" } });
  expect(keptCard.summary).toContain("nothing else of them changes");
  expect(occurrences(keptCard.summary, "everyone who joins this Room later")).toBe(1);
  // Mainline, another schedule: a schedule-only part, which itself names no audience, beside new reading.
  const mainline = await ownerRoomTurn(run, session, [owner, peer], true);
  const scheduled = await proposeGmailSetup(db.pool, config, mainline.run, space, { read: true, application_updates: { fallback_check: { mode: "daily", local_time: "07:00", time_zone: "Asia/Shanghai" } } }, randomUUID());
  expect(scheduled.modelResult, JSON.stringify(scheduled.modelResult)).toMatchObject({ ok: true });
  const scheduledCard = await cardOf(scheduled.modelResult.proposal_id);
  expect(scheduledCard.payload_json).toMatchObject({ on_demand_read: true, audience: { kind: "mainline" }, parts: [expect.objectContaining({ schedule_only: true, local_time: "07:00" })] });
  expect(scheduledCard.payload_json.parts[0].card_summary).not.toContain("Posted in");
  expect(occurrences(scheduledCard.summary, "Posted in the Project mainline")).toBe(1);
  expect(scheduledCard.summary).toContain("everyone who joins this Project later");
  // A part that already names the same audience (a shared rule digest) is not repeated by the card.
  const withRule = await proposeGmailSetup(db.pool, config, room.run, space, { read: true, rule_digest: true }, randomUUID());
  expect(withRule.modelResult, JSON.stringify(withRule.modelResult)).toMatchObject({ ok: true });
  const ruleCard = await cardOf(withRule.modelResult.proposal_id);
  expect(ruleCard.payload_json.parts[0].card_summary).toContain("everyone who joins this Room later");
  expect(occurrences(ruleCard.summary, "everyone who joins this Room later")).toBe(1);
  // Nothing was applied by drafting.
  expect((await catchUpRow(digest.id))).toMatchObject({ status: "active", local_time: "21:30" });
});

// ADR 0039 §3 on real PostgreSQL: a Project, mailbox and kind hold any number of independent tasks. Each is addressed by
// its own id; one confirmed, retimed, paused, run, ended or revoked never touches another; and the mail they share is
// read once by the sync while each business effect is written once.
const DAILY_TASK = { kind: "daily", local_time: "08:00", time_zone: "Europe/London" } as const;
const digestOf = async (proposalId: string) => (await db.pool.query(`SELECT * FROM gmail_digests WHERE proposal_id=$1`, [proposalId])).rows[0];
const draftDigest = async (run: string, input: Record<string, unknown>) => {
  const drafted = await rawProposeDigest(db.pool, run, space, input as never, randomUUID());
  expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
  return String((drafted.modelResult as { proposal_id: string }).proposal_id);
};
const confirmDigest = async (run: string, input: Record<string, unknown>) => {
  const card = await draftDigest(run, input);
  const accepted = await accept(card);
  expect(accepted.statusCode, accepted.body).toBe(200);
  return digestOf(card);
};
const candidatesOf = (result: { modelResult: unknown }) => ((result.modelResult as { candidates?: { digest_id: string }[] }).candidates ?? []).map((c) => c.digest_id).sort();

it("ADR 0039 §3: identical daily summaries are independent tasks — each retimed, paused, run and ended by its own id, changed only where named, and a request naming none is asked which", async () => {
  await connect();
  const { run } = await ownerConversation();
  const a = await confirmDigest(run, DAILY_TASK);
  // An explicit request for another one, identical, is a second task: never a change of the first.
  const b = await confirmDigest(run, { ...DAILY_TASK, create_new: true });
  expect(b.id).not.toBe(a.id);
  const grants = (await db.pool.query(`SELECT g.id,g.subject_id,g.purpose,g.status FROM plugin_data_grants g WHERE g.id = ANY($1) ORDER BY g.created_at`, [[a.grant_id, b.grant_id]])).rows;
  expect(grants).toEqual([{ id: a.grant_id, subject_id: a.id, purpose: "daily_digest", status: "active" }, { id: b.grant_id, subject_id: b.id, purpose: "daily_digest", status: "active" }]);

  // Naming neither: the Agent is answered with both, nothing is drafted and neither is picked.
  const cardsBefore = (await db.pool.query(`SELECT count(*)::int AS n FROM proposals`)).rows[0].n;
  const asked = await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, local_time: "09:00" } as never, randomUUID());
  expect(asked.modelResult).toMatchObject({ ok: false, error: "gmail_digest_target_ambiguous" });
  expect(candidatesOf(asked)).toEqual([a.id, b.id].sort());
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals`)).rows[0].n).toBe(cardsBefore);
  // Both named at once is refused; a name of no task of this mailbox and Project finds nothing.
  expect((await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, digest_id: a.id, create_new: true } as never, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_target_conflict" });
  expect((await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, digest_id: randomUUID() } as never, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_target_not_found" });

  // Named, a card changes that one in place and leaves the other as it was.
  const changed = await confirmDigest(run, { ...DAILY_TASK, local_time: "09:00", digest_id: b.id });
  expect(changed).toMatchObject({ id: b.id, local_time: "09:00", grant_id: expect.any(String) });
  const row = async (id: string) => (await db.pool.query(`SELECT d.status,d.local_time,d.proposal_id,g.status AS grant_status,g.subject_id FROM gmail_digests d
      JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [id])).rows[0];
  expect(await row(a.id)).toEqual({ status: "active", local_time: "08:00", proposal_id: a.proposal_id, grant_status: "active", subject_id: a.id });
  expect(await row(b.id)).toMatchObject({ status: "active", local_time: "09:00", grant_status: "active", subject_id: b.id });

  // Each is retimed and paused by its own id.
  await ok(action("source.gmail.digest.set_time", { digest_id: a.id, local_time: "07:15" }));
  await ok(action("source.gmail.digest.set_status", { digest_id: b.id, status: "paused" }));
  expect(await row(a.id)).toMatchObject({ status: "active", local_time: "07:15" });
  expect(await row(b.id)).toMatchObject({ status: "paused", local_time: "09:00", grant_status: "active" });
  // Both due: only the active one runs, in its own delivery.
  await db.pool.query(`UPDATE gmail_digests SET next_run_at=now(),covered_until=now()-interval '1 hour',retry_not_before=NULL WHERE id = ANY($1)`, [[a.id, b.id]]);
  // (No connection filter: that one is the sync's wake-up of monitors; a daily summary runs on its clock.)
  await startDueGmailDigests(db.pool, config, 20);
  const delivered = (await db.pool.query(`SELECT digest_id FROM gmail_digest_deliveries WHERE digest_id = ANY($1)`, [[a.id, b.id]])).rows.map((r) => r.digest_id);
  expect(delivered).toEqual([a.id]);
  await ok(action("source.gmail.digest.set_status", { digest_id: b.id, status: "active" }));
  // Ending one revokes only its own consent.
  await ok(action("source.gmail.digest.end", { digest_id: a.id }));
  expect(await row(a.id)).toMatchObject({ status: "ended", grant_status: "revoked" });
  expect(await row(b.id)).toMatchObject({ status: "active", grant_status: "active" });
  // With one left a request naming none still asks (change it, or add another) rather than assuming the one there is.
  const again = await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, local_time: "10:00" } as never, randomUUID());
  expect(again.modelResult).toMatchObject({ ok: false, error: "gmail_digest_target_ambiguous" });
  expect(candidatesOf(again)).toEqual([b.id]);
  // The ended one is named as ended: no card revives it.
  expect((await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, digest_id: a.id } as never, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_target_not_found" });
});

it("ADR 0039 §3: concurrent decisions — two changes of one task, one wins; two new cards, two tasks; one card twice, one task", async () => {
  await connect();
  const { run } = await ownerConversation();
  const a = await confirmDigest(run, DAILY_TASK);
  const statuses = async (...cards: string[]) => (await Promise.all(cards.map((card) => accept(card)))).map((r) => r.statusCode).sort();
  // Two changes of the same task drafted against the same version, accepted at once: exactly one applies.
  const [x, y] = [await draftDigest(run, { ...DAILY_TASK, local_time: "09:00", digest_id: a.id }), await draftDigest(run, { ...DAILY_TASK, local_time: "10:00", digest_id: a.id })];
  expect(await statuses(x, y)).toEqual([200, 409]);
  const after = (await db.pool.query(`SELECT proposal_id,local_time FROM gmail_digests WHERE id=$1`, [a.id])).rows[0];
  expect([x, y]).toContain(after.proposal_id);
  expect(after.local_time).toBe(after.proposal_id === x ? "09:00" : "10:00");
  // Two new cards accepted at once are two more tasks, each with its own consent.
  const [m, n] = [await draftDigest(run, { ...DAILY_TASK, create_new: true }), await draftDigest(run, { ...DAILY_TASK, create_new: true })];
  expect(await statuses(m, n)).toEqual([200, 200]);
  const [dm, dn] = [await digestOf(m), await digestOf(n)];
  expect(new Set([a.id, dm.id, dn.id]).size).toBe(3);
  expect(new Set([a.grant_id, dm.grant_id, dn.grant_id]).size).toBe(3);
  // One card accepted twice at once (a retried decision): one task, the retry adds nothing.
  const once = await draftDigest(run, { ...DAILY_TASK, create_new: true });
  const twice = await statuses(once, once);
  expect(twice[0]).toBe(200);
  expect([404, 409]).toContain(twice[1]);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE proposal_id=$1`, [once])).rows[0].n).toBe(1);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE kind='daily' AND status<>'ended'`)).rows[0].n).toBe(4);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE purpose='daily_digest' AND status='active'`)).rows[0].n).toBe(4);
});

it("ADR 0039 §3: members' tasks of one Project stay apart — another member neither lists, names, changes nor accepts the owner's, and keeps their own", async () => {
  await connect();
  const { run, hostId } = await ownerConversation();
  const mine = await confirmDigest(run, DAILY_TASK);
  // The peer connects their own mailbox and drafts in their own conversation of the same Project.
  Object.assign(google, { profileEmail: "peer@gmail.example", nextSub: "2002" });
  as(peer);
  await connect();
  const theirs = await ownerConversation(hostId, peer);
  // The owner's task is no candidate of the peer's: their request naming none is a new task of their own mailbox.
  const card = await draftDigest(theirs.run, DAILY_TASK);
  // Naming the owner's task finds nothing (and says nothing about it).
  const named = await rawProposeDigest(db.pool, theirs.run, space, { ...DAILY_TASK, digest_id: mine.id } as never, randomUUID());
  expect(named.modelResult).toMatchObject({ ok: false, error: "gmail_digest_target_not_found" });
  expect(JSON.stringify(named.modelResult)).not.toContain(mine.grant_id);
  // The owner cannot accept the peer's card, nor the peer manage the owner's task.
  as(owner);
  expect((await accept(card)).statusCode).toBe(404);
  as(peer);
  for (const [id, payload] of [["source.gmail.digest.set_status", { status: "paused" }], ["source.gmail.digest.set_time", { local_time: "06:00" }], ["source.gmail.digest.end", {}]] as const)
    expect((await action(id, { digest_id: mine.id, ...payload })).statusCode).toBe(404);
  const accepted = await accept(card);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const peerDigest = await digestOf(card);
  expect(peerDigest).toMatchObject({ owner_user_id: peer, project_id: project, status: "active" });
  expect(peerDigest.gmail_connection_id).not.toBe(mine.gmail_connection_id);
  expect((await db.pool.query(`SELECT data_owner_user_id,subject_id FROM plugin_data_grants WHERE id=$1`, [peerDigest.grant_id])).rows[0]).toEqual({ data_owner_user_id: peer, subject_id: peerDigest.id });
  // Ended by the peer, theirs ends alone.
  await ok(action("source.gmail.digest.end", { digest_id: peerDigest.id }));
  as(owner);
  expect((await db.pool.query(`SELECT d.status,d.local_time,g.status AS grant_status FROM gmail_digests d JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [mine.id])).rows[0])
    .toEqual({ status: "active", local_time: "08:00", grant_status: "active" });
  // The owner naming the peer's task finds nothing either.
  expect((await rawProposeDigest(db.pool, run, space, { ...DAILY_TASK, digest_id: peerDigest.id } as never, randomUUID())).modelResult)
    .toMatchObject({ ok: false, error: "gmail_digest_target_not_found" });
});

it("ADR 0039 §3: two application automations of one mailbox share its sync; each round may write a different effect of the same message, an identical one is written once", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const conversation = await ownerConversation();
  const confirm = async (input: Record<string, unknown>) => {
    const drafted = await rawProposeApplicationCard(db.pool, config, conversation.run, space, { effects: ["interview", "deadline"], ...input } as never, randomUUID());
    expect(drafted.modelResult, JSON.stringify(drafted)).toMatchObject({ ok: true });
    const card = String(drafted.modelResult.proposal_id);
    expect((await accept(card)).statusCode).toBe(200);
    return digestOf(card);
  };
  const first = await confirm({}), second = await confirm({ create_new: true });
  expect(second.id).not.toBe(first.id);
  const eth = await application("ETH Zurich", "PhD in Computer Science");
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds' WHERE id = ANY($1)`, [[first.id, second.id]]);
  const mail = deliver({ at: Math.floor(Date.now() / 1000) * 1000 - 30_000, subject: `${SUBJECT_MARK} Interview`, body: `${BODY_MARK} Your interview is on 2027-01-20.` });
  const messageGets = () => google.calls.filter((c) => c.url.includes(`/messages/${mail.id}`)).length;
  expect(await syncGmailMailbox(config, db.pool, connectionId)).toMatchObject({ status: "synced" });
  // One sync of the mailbox records the message for each automation.
  expect((await items(first.id)).map((r) => r.google_message_id)).toEqual([mail.id]);
  expect((await items(second.id)).map((r) => r.google_message_id)).toEqual([mail.id]);
  const syncGets = messageGets();
  expect(syncGets).toBeLessThanOrEqual(1);
  // Each starts its own round in its own execution conversation.
  expect(await startDueGmailDigests(db.pool, config, 20, connectionId)).toBe(2);
  const [r1, r2] = [await runningDelivery(first.id), await runningDelivery(second.id)];
  expect(r1.run_id).not.toBe(r2.run_id);
  const apply = (call: Awaited<ReturnType<typeof launch>>["call"], effect: Record<string, unknown>) => async () =>
    call("plugin.phd_application.mail_fact.apply", { project_id: project, application_id: eth, expected_revision: (await appRow(eth)).revision,
      source: { kind: "gmail", message_id: mail.id, received_at: iso(mail.at) }, effect });
  const factOf = (response: OperationToolResponse) => (response.body as { data: Record<string, unknown> }).data;
  const one = await launch(conversation.run, r1.run_id, conversation.hostId);
  const two = await launch(conversation.run, r2.run_id, conversation.hostId);
  for (const round of [one, two]) expect((await round.call("source.gmail.digest.read", {})).httpStatus).toBe(200);
  const interview = { kind: "status", status: "interview" };
  const recorded = await apply(one.call, interview)();
  expect(factOf(recorded)).toMatchObject({ outcome: "recorded", replayed: false, after: "interview" });
  // The other automation reaching the same conclusion writes nothing again.
  const replayed = await apply(two.call, interview)();
  expect(replayed.httpStatus, JSON.stringify(replayed.body)).toBe(200);
  expect(factOf(replayed)).toMatchObject({ outcome: "recorded", replayed: true });
  // A different effect of the same message from the other automation is its own write.
  const deadline = await apply(two.call, { kind: "deadline", deadline_kind: "interview", due_on: "2027-01-20" })();
  expect(factOf(deadline)).toMatchObject({ outcome: "recorded", replayed: false, after: "2027-01-20" });
  const facts = (await db.pool.query(`SELECT effect_key,count(*)::int AS n FROM plugin_phd_application.application_mail_facts WHERE source_message_id=$1 GROUP BY effect_key ORDER BY effect_key`, [mail.id])).rows;
  expect(facts).toHaveLength(2);
  expect(facts.every((f) => f.n === 1)).toBe(true);
  expect(await appRow(eth)).toMatchObject({ status: "interview" });
});

/** The Project's mainline conversation (every Project reader reads it). */
async function mainlineConversation() {
  const room = (await db.pool.query<{ id: string }>(`SELECT id FROM rooms WHERE space_id=$1 AND project_id=$2 AND is_mainline`, [space, project])).rows[0]!.id, session = randomUUID();
  await db.pool.query(`DELETE FROM sessions WHERE room_id=$1`, [room]);
  await db.pool.query(`INSERT INTO sessions (id,space_id,room_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, room, project]);
  return { room, session };
}

it("lets a Project writer set up and run several application updates on a mailbox its owner offered to the Project, within the offer only (ADR 0039 §2)", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run, hostId } = await ownerConversation();
  const mainline = await mainlineConversation();
  const query = (id: string, input: Record<string, unknown>) => app.inject({ method: "GET", url: `/api/v1/queries/${id}?input=${encodeURIComponent(JSON.stringify(input))}` });
  const grants = async () => ok(query("project.resource_grant.list", { project_id: project, include_ended: true }));
  const create = (input: Record<string, unknown> = {}) => action("source.gmail.application_updates.project_create", { project_id: project, ...input });
  const digestRow = async (id: string) => (await db.pool.query(`SELECT d.*,s.user_id AS session_user,s.room_id AS session_room,g.status AS consent_status,g.expires_at AS consent_expires
      FROM gmail_digests d JOIN sessions s ON s.id=d.session_id LEFT JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [id])).rows[0];

  // Nobody offered a mailbox: a writer cannot use one, and membership alone grants nothing.
  as(peer);
  const none = await create();
  expect(none.statusCode, none.body).toBe(409);
  expect(none.json().error.details?.code ?? none.body).toContain("project_resource_no_grant");

  // Only the owner offers their own mailbox; a peer naming it is refused as an unknown resource.
  const peerOffer = await action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId, purposes: ["application_update"] });
  expect(peerOffer.statusCode).toBe(404);
  as(owner);
  const saved = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
    purposes: ["application_update"], member_scope: "current", outputs: ["interview", "offer", "rejected", "under_review"], max_tasks: 2, max_runs_per_day: 1 }));
  expect(saved).toMatchObject({ created: true, grant: { mine: true, member_scope: "current", status: "active", max_tasks: 2, resource_label: expect.stringMatching(/^Gmail \(owner@gmail\.example\) · [0-9a-f]{6}$/) } });
  expect(saved.grant.member_user_ids).toContain(peer);
  expect(saved.grant.execution_label).toBeTruthy();
  const grantId = saved.grant.grant_id as string;

  // The Project reads the offer content-free: never the address.
  as(peer);
  const listed = await grants();
  expect(listed.grants).toEqual([expect.objectContaining({ grant_id: grantId, mine: false, can_use: true, resource_label: expect.stringMatching(/^Gmail mailbox · [0-9a-f]{6}$/), tasks_in_use: 0 })]);
  expect(JSON.stringify(listed)).not.toContain("owner@gmail.example");

  // Within the offer: two independent automations, set up at once without asking the owner.
  const first = await ok(create());
  expect(first).toMatchObject({ state: "created", request_id: null, exceeded: [] });
  const second = await ok(create({ effects: ["interview"], fallback_check: { mode: "daily", local_time: "08:00", time_zone: "UTC" } }));
  expect(second.state).toBe("created");
  expect(second.digest_id).not.toBe(first.digest_id);
  const d1 = await digestRow(first.digest_id);
  // The mailbox owner's automation, in their own private execution conversation; the results go to the Project mainline.
  expect(d1).toMatchObject({ owner_user_id: owner, kind: "application", status: "active", notice_session_id: mainline.session, session_user: owner, session_room: null, consent_status: "active" });
  expect(d1.effects.sort()).toEqual(["interview", "offer", "rejected", "under_review"]);
  expect(d1.runtime_binding.sent_from).toBeTruthy();
  const uses = (await db.pool.query(`SELECT id,subject_id,responsible_user_id,grant_id FROM project_resource_grant_uses WHERE grant_id=$1 ORDER BY created_at`, [grantId])).rows;
  expect(uses).toHaveLength(2);
  expect(uses.every((use) => use.responsible_user_id === peer)).toBe(true);
  expect(d1.proposal_id).toBe(uses[0].id);

  // Outside the offer: an output it does not allow (and a third task) is not created but asked of the owner, naming both.
  const wider = await ok(create({ effects: ["deadline"] }));
  expect(wider).toMatchObject({ state: "requested", digest_id: null, exceeded: ["output", "max_tasks"] });
  // And beyond its task cap too.
  const third = await ok(create());
  expect(third).toMatchObject({ state: "requested", exceeded: ["max_tasks"] });

  // The writer manages them as the Project's shared automations: list, pause, resume, change the missed-mail check.
  const shared = await ok(query("source.gmail.application_updates.project_list", { project_id: project }));
  expect(shared.automations.map((a: { digest_id: string }) => a.digest_id).sort()).toEqual([first.digest_id, second.digest_id].sort());
  expect(JSON.stringify(shared)).not.toContain("owner@gmail.example");
  await ok(action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: first.digest_id, status: "paused" }));
  await ok(action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: first.digest_id, status: "active" }));
  expect(await ok(action("source.gmail.application_updates.project_set_schedule", { project_id: project, digest_id: second.digest_id,
    fallback_check: { mode: "daily", local_time: "09:30", time_zone: "UTC" } }))).toMatchObject({ changed: true });
  // The writer still reads none of the owner's mail or automations of their own.
  const peerOwn = await app.inject({ method: "GET", url: "/api/v1/sources/gmail/digests" });
  expect(peerOwn.body).not.toContain(first.digest_id);

  // A run is admitted against the offer as it is now; the daily cap holds the second automation's run.
  await newMail(connectionId, first.digest_id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, first.digest_id)).toBe("started");
  const delivery = await runningDelivery(first.digest_id);
  // It runs in the owner's private execution conversation, never the writer's.
  expect((await loadRunRow(delivery.run_id))).toMatchObject({ session_id: d1.session_id, owner_user_id: owner });
  void hostId; void run;
  await newMail(connectionId, second.digest_id, 1);
  expect(await startGmailDigestDelivery(db.pool, config, second.digest_id)).toBe("waiting");
  expect((await digestRow(second.digest_id)).last_error_code).toBe("gmail_resource_grant_daily_limit");
  const events = (await db.pool.query(`SELECT event,code FROM project_resource_grant_events WHERE grant_id=$1 AND event IN ('run_admitted','run_refused') ORDER BY created_at`, [grantId])).rows;
  expect(events).toEqual([{ event: "run_admitted", code: null }, { event: "run_refused", code: "grant_daily_runs_reached" }]);

  // The owner reviews the requests: approving one sets it up once, as asked; declining one sets up nothing.
  as(owner);
  const ownerView = await grants();
  expect(ownerView.requests.map((r: { request_id: string; status: string; to_me: boolean }) => [r.request_id, r.status, r.to_me]))
    .toEqual(expect.arrayContaining([[wider.request_id, "pending", true], [third.request_id, "pending", true]]));
  as(admin);
  expect((await accept(wider.request_id)).statusCode).toBe(404);
  as(owner);
  const approved = await accept(wider.request_id);
  expect(approved.statusCode, approved.body).toBe(200);
  const approvedUse = (await db.pool.query(`SELECT subject_id,grant_id,responsible_user_id FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [wider.request_id])).rows;
  expect(approvedUse).toHaveLength(1);
  expect(approvedUse[0].responsible_user_id).toBe(peer);
  expect((await digestRow(approvedUse[0].subject_id)).effects).toEqual(["deadline"]);
  expect((await accept(wider.request_id)).statusCode).not.toBe(500);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [wider.request_id])).rows[0].n).toBe(1);
  const declined = await app.inject({ method: "POST", url: `/api/v1/proposals/${third.request_id}/reject`, headers: { "idempotency-key": randomUUID() }, payload: {} });
  expect(declined.statusCode, declined.body).toBe(200);
  expect((await db.pool.query(`SELECT 1 FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [third.request_id])).rows).toHaveLength(0);
  as(peer);
  expect((await grants()).requests.find((r: { request_id: string }) => r.request_id === third.request_id)).toMatchObject({ status: "declined", to_me: false });

  // Revoking the offer stops what depends on it at once (their consents end; nothing runs or is read any more); the
  // Project's rules and their results stay, paused until an editor resumes them under a new offer (ADR 0040 §4).
  as(owner);
  const revoked = await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: grantId }));
  expect(revoked).toMatchObject({ status: "revoked", tasks_ended: 3 });
  for (const id of [first.digest_id, second.digest_id, approvedUse[0].subject_id])
    expect(await digestRow(id)).toMatchObject({ status: "paused", waiting_on: "gmail_resource_authorization_ended", consent_status: "revoked" });
  expect(await runningDelivery(first.digest_id)).toBeUndefined();
  expect(await startGmailDigestDelivery(db.pool, config, first.digest_id)).toBe("not_due");
  as(peer);
  expect((await create()).statusCode).toBe(409);

  // A new offer for current and future writers: a writer who leaves the Project loses their rights at once, and the rule
  // they set up keeps running on the offer (it is the Project's, ADR 0040 §1); an offer that expires stops what depends on it.
  as(owner);
  const future = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
    purposes: ["application_update"], member_scope: "future", expires_at: new Date(Date.now() + 86_400_000).toISOString() }));
  expect(future.grant).toMatchObject({ member_scope: "future", member_user_ids: null });
  as(peer);
  const later = await ok(create());
  const { endProjectDataConsents } = await import("../src/composition/projectConsentRevocation.js");
  await withTransaction(db.pool, async (tx) => {
    await endProjectDataConsents(tx, { spaceId: space, projectId: project, userId: peer, endedByUserId: owner });
    await tx.query(`DELETE FROM project_members WHERE space_id=$1 AND project_id=$2 AND user_id=$3`, [space, project, peer]);
  });
  expect(await digestRow(later.digest_id)).toMatchObject({ status: "active", waiting_on: null, consent_status: "active", created_by_user_id: peer });
  expect((await db.pool.query(`SELECT status,end_reason FROM project_resource_grant_uses WHERE subject_id=$1`, [later.digest_id])).rows[0])
    .toMatchObject({ status: "active", end_reason: null });
  const laterRow = await digestRow(later.digest_id);
  const { admitGrantedApplicationRun } = await import("../src/modules/sources/gmail/gmailGrantedApplicationUpdates.js");
  expect((await withTransaction(db.pool, (tx) => admitGrantedApplicationRun(tx, laterRow))).state).toBe("admitted");
  // The departed creator manages nothing any more: the rule is not theirs.
  expect((await action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: later.digest_id, status: "paused" })).statusCode).toBe(404);
  expect((await digestRow(later.digest_id)).status).toBe("active");
  // The offer itself stays; another writer could still use it until it expires.
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, peer]);
  const again = await ok(create());
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [future.grant.grant_id]);
  as(owner);
  // Read as expired at once; a run start refuses it, and the heartbeat ends the offer and the automation's consent.
  expect((await grants()).grants.find((g: { grant_id: string }) => g.grant_id === future.grant.grant_id)).toMatchObject({ status: "expired", can_use: false });
  expect(await startGmailDigestDelivery(db.pool, config, again.digest_id)).toBe("ended");
  expect(await digestRow(again.digest_id)).toMatchObject({ status: "paused", waiting_on: "gmail_resource_authorization_ended", consent_status: "revoked" });
  // The rule set up by the creator who left also stops depending on the expired offer, kept.
  await startDueGmailDigests(db.pool, config);
  expect(await digestRow(later.digest_id)).toMatchObject({ status: "paused", waiting_on: "gmail_resource_authorization_ended", consent_status: "revoked" });
  await startDueGmailDigests(db.pool, config);
  expect((await db.pool.query(`SELECT status,end_reason FROM project_resource_grants WHERE id=$1`, [future.grant.grant_id])).rows[0]).toEqual({ status: "expired", end_reason: "grant_expired" });

  // Another Project sees none of it.
  const other = randomUUID();
  await db.pool.query(`INSERT INTO projects (id,space_id,name,owner_user_id,status,created_at,updated_at) VALUES ($1,$2,'Other',$3,'active',now(),now())`, [other, space, owner]);
  as(peer);
  expect((await query("project.resource_grant.list", { project_id: other })).statusCode).toBe(404);
  expect((await action("source.gmail.application_updates.project_create", { project_id: other })).statusCode).toBe(404);
});

it("offers a mailbox to the Project from its owner's own turn, and a writer's own turn in the mainline sets up application updates on it (ADR 0039 §2)", async () => {
  await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const { run, session } = await ownerConversation();
  const mainline = await mainlineConversation();
  const tools = ["project.resource_grant.list", "project.resource_grant.propose", "project.resource_grant.propose_revoke", "source.gmail.application_updates.project_create"];
  const call = async (turn: string, name: string, args: Record<string, unknown>) => await toolCall(await loadRunRow(turn), name, args) as OperationToolResponse;

  // The owner asks in their own conversation: the Agent drafts the card only they see; nothing is offered yet.
  const ownerTurnRun = await memberTurn(run, owner, session, tools);
  expect(ownerTurnRun.offered).toEqual(expect.arrayContaining(tools));
  const drafted = await call(ownerTurnRun.id, "project.resource_grant.propose", { resource_kind: "gmail_mailbox", purposes: ["application_update"], member_scope: "future", max_tasks: 5 });
  expect(drafted.httpStatus, JSON.stringify(drafted.body)).toBe(200);
  const card = (drafted.body as { data: { state: string; proposal_id: string } }).data;
  expect(card.state).toBe("pending");
  const stored = (await db.pool.query(`SELECT owner_user_id,visibility,summary FROM proposals WHERE id=$1`, [card.proposal_id])).rows[0];
  expect(stored).toMatchObject({ owner_user_id: owner, visibility: "private" });
  expect(stored.summary).toContain("every person who can edit the Project, now and later");
  expect((await db.pool.query(`SELECT 1 FROM project_resource_grants WHERE space_id=$1`, [space])).rows).toHaveLength(0);
  as(peer);
  expect((await accept(card.proposal_id)).statusCode).toBe(404);
  as(owner);
  const accepted = await accept(card.proposal_id);
  expect(accepted.statusCode, accepted.body).toBe(200);
  const grant = (await db.pool.query(`SELECT id,member_scope,max_tasks,proposal_id FROM project_resource_grants WHERE space_id=$1 AND status='active'`, [space])).rows[0];
  expect(grant).toMatchObject({ member_scope: "future", max_tasks: 5, proposal_id: card.proposal_id });

  // The writer's own turn in the Project mainline: lists the offer content-free, then sets up an automation on it whose
  // results come back to this conversation.
  const peerTurn = await memberTurn(run, peer, mainline.session, tools);
  // A mainline turn is read by the Project's readers, as Room Runs are: `selected_users` with a grant for each.
  await db.pool.query(`UPDATE runs SET visibility='selected_users' WHERE id=$1`, [peerTurn.id]);
  await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
    VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), space, peerTurn.id, owner, peer]);
  const listed = await call(peerTurn.id, "project.resource_grant.list", { project_id: project });
  expect(listed.httpStatus, JSON.stringify(listed.body)).toBe(200);
  expect(JSON.stringify(listed.body)).not.toContain("owner@gmail.example");
  const created = await call(peerTurn.id, "source.gmail.application_updates.project_create", { project_id: project });
  expect(created.httpStatus, JSON.stringify(created.body)).toBe(200);
  const result = (created.body as { data: { state: string; digest_id: string } }).data;
  expect(result.state).toBe("created");
  expect((await db.pool.query(`SELECT owner_user_id,notice_session_id FROM gmail_digests WHERE id=$1`, [result.digest_id])).rows[0])
    .toEqual({ owner_user_id: owner, notice_session_id: mainline.session });
  // The writer cannot offer what is not theirs.
  const notTheirs = await call(peerTurn.id, "project.resource_grant.propose", { resource_kind: "gmail_mailbox", purposes: ["application_update"] });
  expect(notTheirs.httpStatus).toBe(409);
  expect(JSON.stringify(notTheirs.body)).toContain("project_resource_none");

  // Only the owner stops their offer. The writer's turn cannot, by its id (unknown to them) or without one (none of theirs).
  const impersonated = await call(peerTurn.id, "project.resource_grant.propose_revoke", { grant_id: grant.id });
  expect(impersonated.httpStatus).toBe(404);
  const noneOfTheirs = await call(peerTurn.id, "project.resource_grant.propose_revoke", {});
  expect(noneOfTheirs.httpStatus, JSON.stringify(noneOfTheirs.body)).toBe(200);
  expect((noneOfTheirs.body as { data: { state: string; proposal_id: string | null } }).data).toMatchObject({ state: "not_granted", proposal_id: null });
  // The owner's own turn drafts the card only they see; nothing stops until they accept it, and only they can.
  const ownerAgain = await memberTurn(run, owner, session, tools);
  const stopCard = await call(ownerAgain.id, "project.resource_grant.propose_revoke", { resource_kind: "gmail_mailbox" });
  expect(stopCard.httpStatus, JSON.stringify(stopCard.body)).toBe(200);
  const stop = (stopCard.body as { data: { state: string; proposal_id: string } }).data;
  expect(stop.state).toBe("pending");
  expect((await db.pool.query(`SELECT owner_user_id,visibility,proposal_type,summary FROM proposals WHERE id=$1`, [stop.proposal_id])).rows[0])
    .toMatchObject({ owner_user_id: owner, visibility: "private", proposal_type: "project_resource_grant_revoke", summary: expect.stringContaining("1 task(s)") });
  expect((await db.pool.query(`SELECT status FROM project_resource_grants WHERE id=$1`, [grant.id])).rows[0].status).toBe("active");
  as(peer);
  expect((await accept(stop.proposal_id)).statusCode).toBe(404);
  as(owner);
  const stopped = await accept(stop.proposal_id);
  expect(stopped.statusCode, stopped.body).toBe(200);
  expect((await db.pool.query(`SELECT status,end_reason FROM project_resource_grants WHERE id=$1`, [grant.id])).rows[0]).toEqual({ status: "revoked", end_reason: "owner_revoked" });
  // The Project rule stops depending on the revoked offer and is kept (ADR 0040 §4).
  expect((await db.pool.query(`SELECT status,waiting_on FROM gmail_digests WHERE id=$1`, [result.digest_id])).rows[0]).toEqual({ status: "paused", waiting_on: "gmail_resource_authorization_ended" });
});

it("takes one of an offer's daily runs only when a Run actually starts, never on a tick that starts nothing, and never more than the cap at once (ADR 0039 §2)", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await ownerConversation();
  await mainlineConversation();
  const counted = async (grantId: string) => (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_admitted'`, [grantId])).rows[0]!.n;
  as(owner);
  const saved = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
    purposes: ["application_update"], member_scope: "future", max_runs_per_day: 2 }));
  const grantId = saved.grant.grant_id as string;
  as(peer);
  const a = (await ok(action("source.gmail.application_updates.project_create", { project_id: project }))).digest_id as string;
  const b = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"] }))).digest_id as string;

  // No new mail: nothing starts and nothing is counted.
  expect(await startGmailDigestDelivery(db.pool, config, a)).toBe("nothing_new");
  // Mail is waiting, but a recovery is still due first: nothing starts and nothing is counted.
  await newMail(connectionId, a, 1);
  await db.pool.query(`UPDATE gmail_digests SET mail_recovery_after=now()-interval '1 hour' WHERE id=$1`, [a]);
  expect(await startGmailDigestDelivery(db.pool, config, a)).toBe("not_due");
  expect(await counted(grantId)).toBe(0);
  await db.pool.query(`UPDATE gmail_digests SET mail_recovery_after=NULL WHERE id=$1`, [a]);

  // A Run starts: one counted.
  expect(await startGmailDigestDelivery(db.pool, config, a)).toBe("started");
  expect(await counted(grantId)).toBe(1);
  // The second automation's conversation is busy with a turn (here: that Run, moved into it): it waits, uncounted, and not
  // as a cap refusal.
  await newMail(connectionId, b, 1);
  const aRun = (await runningDelivery(a)).run_id as string;
  const aSession = (await db.pool.query(`SELECT session_id FROM runs WHERE id=$1`, [aRun])).rows[0].session_id;
  await db.pool.query(`UPDATE runs SET session_id=(SELECT session_id FROM gmail_digests WHERE id=$2) WHERE id=$1`, [aRun, b]);
  expect(await startGmailDigestDelivery(db.pool, config, b)).toBe("waiting");
  await db.pool.query(`UPDATE runs SET session_id=$2 WHERE id=$1`, [aRun, aSession]);
  expect(await counted(grantId)).toBe(1);
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [b])).rows[0].last_error_code).not.toBe("gmail_resource_grant_daily_limit");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_events WHERE grant_id=$1 AND event='run_refused'`, [grantId])).rows[0].n).toBe(0);

  // Two starts under one grant at once never both take its last run: the cap is serialized per grant to the commit.
  const { reserveGrantedRun, recordGrantedRunStarted } = await import("../src/modules/projectResources/grants.js");
  const uses = (await db.pool.query(`SELECT * FROM project_resource_grant_uses WHERE grant_id=$1 ORDER BY id`, [grantId])).rows;
  const race = await Promise.all(uses.map((use) => withTransaction(db.pool, async (tx) => {
    const reserved = await reserveGrantedRun(tx, use);
    if (reserved.ok) { await new Promise((resolve) => setTimeout(resolve, 100)); await recordGrantedRunStarted(tx, use); }
    return reserved.ok;
  })));
  expect(race.filter(Boolean)).toHaveLength(1);
  expect(await counted(grantId)).toBe(2);
  // The cap is reached: the next start waits for the window, visibly, and counts nothing more.
  await db.pool.query(`UPDATE gmail_digests SET retry_not_before=NULL WHERE id=$1`, [b]);
  expect(await startGmailDigestDelivery(db.pool, config, b)).toBe("waiting");
  expect((await db.pool.query(`SELECT last_error_code FROM gmail_digests WHERE id=$1`, [b])).rows[0].last_error_code).toBe("gmail_resource_grant_daily_limit");
  expect(await counted(grantId)).toBe(2);

  // Revoking still ends everything at once; a start afterwards counts nothing.
  as(owner);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: grantId }));
  await db.pool.query(`UPDATE gmail_digests SET retry_not_before=NULL WHERE id=ANY($1::varchar[])`, [[a, b]]);
  expect(await startGmailDigestDelivery(db.pool, config, b)).toBe("not_due");
  expect(await counted(grantId)).toBe(2);
});

it("decides a new task on an offer under the offer's lock: two writers at once never pass its task cap, and a revocation or a narrowed scope racing it never leaves a task beyond it (ADR 0039 §2)", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await ownerConversation();
  await mainlineConversation();
  const second = randomUUID();
  await seedSpaceMember(db.pool, { space, user: second });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, second]);
  const { projectCreateApplicationUpdate } = await import("../src/modules/projectResources/gmailApplicationUse.js");
  const { revokeOwnGrant } = await import("../src/modules/projectResources/operations.js");
  // Each writer's own command in its own transaction, as the operation core runs it (the explicit offer or the only one).
  const createAs = (userId: string, input: Record<string, unknown> = {}) => withTransaction(db.pool, (tx) => projectCreateApplicationUpdate(tx, config,
    { spaceId: space, userId, runId: null, agentId: null, sessionId: null }, { project_id: project, ...input }, { lockAuthority: true, key: null }));
  const activeUses = async (grantId: string) => (await db.pool.query<{ subject_id: string; outputs: string[] }>(
    `SELECT subject_id,outputs FROM project_resource_grant_uses WHERE grant_id=$1 AND status='active'`, [grantId])).rows;
  // Rules that can still run (a rule whose offer ended is kept, paused and waiting for a new offer: ADR 0040 §4).
  const liveDigests = async () => (await db.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM gmail_digests WHERE project_id=$1 AND kind='application' AND status='active' AND waiting_on IS NULL`, [project])).rows[0]!.n;
  const offer = async (limits: Record<string, unknown>) => {
    as(owner);
    return (await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
      purposes: ["application_update"], member_scope: "future", ...limits }))).grant as { grant_id: string; revision: number };
  };

  // A cap of one task, two writers at once, by the offer named and by the only offer: one is set up, the other is asked
  // of the owner — never two.
  const capped = await offer({ max_tasks: 1 });
  const both = await Promise.all([createAs(peer, { grant_id: capped.grant_id }), createAs(second)]);
  expect(both.map((r) => r.state).sort()).toEqual(["created", "requested"]);
  expect(both.find((r) => r.state === "requested")).toMatchObject({ digest_id: null, exceeded: ["max_tasks"] });
  expect(await activeUses(capped.grant_id)).toHaveLength(1);
  expect(await liveDigests()).toBe(1);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM proposals WHERE space_id=$1 AND proposal_type='project_resource_request' AND status='pending'`, [space])).rows[0].n).toBe(1);

  // Revoked while a writer sets one up: whichever commits first, no task outlives the offer.
  as(owner);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: capped.grant_id }));
  const open = await offer({});
  const [created, revoked] = await Promise.allSettled([createAs(peer), withTransaction(db.pool, (tx) => revokeOwnGrant(tx, space, owner, project, open.grant_id))]);
  expect(revoked.status).toBe("fulfilled");
  expect(await activeUses(open.grant_id)).toHaveLength(0);
  expect(await liveDigests()).toBe(0);
  if (created.status === "rejected") expect(String((created.reason as { code?: string }).code)).toMatch(/project_resource_grant_changed|project_resource_no_grant/);

  // Narrowed to one fact while a writer sets one up recording two: it is either asked of the owner, or set up and then
  // ended by the narrowing — never left recording more than the offer now allows.
  const wide = await offer({});
  const [racing, narrowed] = await Promise.all([
    createAs(peer, { effects: ["interview", "offer"] }),
    (async () => { as(owner); return action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
      purposes: ["application_update"], member_scope: "future", outputs: ["interview"], grant_id: wide.grant_id, expected_revision: wide.revision }); })(),
  ]);
  expect(narrowed.statusCode, narrowed.body).toBe(200);
  expect(["created", "requested"]).toContain(racing.state);
  for (const use of await activeUses(wide.grant_id)) expect(use.outputs.every((o) => o === "interview")).toBe(true);
  expect(await liveDigests()).toBe(0);
  // Within the narrowed offer it is set up at once.
  expect(await createAs(second, { effects: ["interview"] })).toMatchObject({ state: "created" });
  expect(await activeUses(wide.grant_id)).toHaveLength(1);
});

it("ADR 0040: an owner's approval beyond a task cap stays a legitimate exception when another rule on the offer stops, and never lets the cap be passed without one", async () => {
  const connectionId = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await ownerConversation();
  await mainlineConversation();
  const second = randomUUID();
  await seedSpaceMember(db.pool, { space, user: second });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, second]);
  const { projectCreateApplicationUpdate } = await import("../src/modules/projectResources/gmailApplicationUse.js");
  const { grantUsage } = await import("../src/modules/projectResources/grants.js");
  const createAs = (userId: string, input: Record<string, unknown> = {}) => withTransaction(db.pool, (tx) => projectCreateApplicationUpdate(tx, config,
    { spaceId: space, userId, runId: null, agentId: null, sessionId: null }, { project_id: project, ...input }, { lockAuthority: true, key: null }));
  as(owner);
  const capped = (await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: connectionId,
    purposes: ["application_update"], member_scope: "future", max_tasks: 1 }))).grant as { grant_id: string };
  const first = await createAs(peer);
  expect(first.state).toBe("created");
  const beyond = await createAs(second);
  expect(beyond).toMatchObject({ state: "requested", exceeded: ["max_tasks"] });
  const another = await createAs(second, { effects: ["interview"] });
  expect(another).toMatchObject({ state: "requested", exceeded: ["max_tasks"] });

  // The first rule stops; stopping ends its use, so the cap has room again (its count falls to zero).
  as(peer);
  await ok(action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id: first.digest_id, status: "stopped" }));
  expect((await grantUsage(db.pool, capped.grant_id)).tasks).toBe(0);
  // Approving the request asked beyond the cap applies it once, as asked: no shortfall it did not name (the cap's room is
  // no new shortfall), and its use is the one task now on the offer.
  as(owner);
  const approved = await accept(beyond.request_id!);
  expect(approved.statusCode, approved.body).toBe(200);
  expect((await grantUsage(db.pool, capped.grant_id)).tasks).toBe(1);
  // The other request, also asked beyond the cap, is still a legitimate exception the owner may approve: past the cap
  // only on that approval, never by itself.
  const exception = await accept(another.request_id!);
  expect(exception.statusCode, exception.body).toBe(200);
  expect((await grantUsage(db.pool, capped.grant_id)).tasks).toBe(2);
  // A writer's new rule is still asked of the owner.
  expect(await createAs(peer)).toMatchObject({ state: "requested", exceeded: ["max_tasks"] });
  // A retried approval applies nothing again.
  expect((await accept(beyond.request_id!)).statusCode).not.toBe(500);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE request_proposal_id=ANY($1::varchar[])`, [[beyond.request_id, another.request_id]])).rows[0].n).toBe(2);
});

it("ADR 0040: a Project reader offers their own mailbox but sets up no rule; its rules are the Project's — editors create and manage, viewers read, a manual check moves no slot, a disconnect waits and the same account's return resumes, a pause or a stop never revives", async () => {
  // A third person who only reads the Project (viewer), with their own Gmail and PhD Application enabled for them.
  const reader = randomUUID(), viewer = randomUUID();
  for (const user of [reader, viewer]) {
    await seedSpaceMember(db.pool, { space, user });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, user]);
  }
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, reader, {}));
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  as(reader);
  google.profileEmail = "reader@gmail.example";
  const mailbox = await connect();
  await ownerConversation(undefined, reader);
  await mainlineConversation();
  const query = (id: string, input: Record<string, unknown>) => app.inject({ method: "GET", url: `/api/v1/queries/${id}?input=${encodeURIComponent(JSON.stringify(input))}` });
  const list = async () => ok(query("source.gmail.application_updates.project_list", { project_id: project }));
  const rule = async (id: string) => (await db.pool.query(`SELECT d.status,d.waiting_on,d.ownership,d.created_by_user_id,d.updated_by_user_id,d.last_error_code,d.catch_up_next_at,d.run_requested_at,
      d.owner_user_id,g.status AS consent_status FROM gmail_digests d LEFT JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [id])).rows[0];
  const setStatus = (digest_id: string, status: string) => action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id, status });
  const daily = (local_time: string) => ({ mode: "daily", local_time, time_zone: "UTC" });

  // The reader offers it without editing the Project; creating a rule is an editor's, even on the reader's own offer.
  const offer = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox,
    purposes: ["application_update"], member_scope: "future", max_tasks: 3 }));
  // A reader's own offer is not theirs to set rules up on: the page offers it to nobody but the Project's editors.
  expect(offer.grant).toMatchObject({ mine: true, status: "active", can_use: false, unavailable_reason: "project_write_required" });
  const readerCreate = await action("source.gmail.application_updates.project_create", { project_id: project, fallback_check: daily("07:00") });
  expect(readerCreate.statusCode).toBe(409);
  expect(readerCreate.json().error.metadata.code).toBe("gmail_digest_project_edit_required");
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE owner_user_id=$1`, [reader])).rows[0].n).toBe(0);
  // The reader manages none of the Project's rules either.
  as(peer);
  const own = await ok(action("source.gmail.application_updates.project_create", { project_id: project, fallback_check: daily("07:00") }));
  expect(own.state).toBe("created");
  expect(await rule(own.digest_id)).toMatchObject({ ownership: "project", owner_user_id: reader, created_by_user_id: peer, status: "active", waiting_on: null, consent_status: "active" });
  as(reader);
  const readerView = await list();
  for (const item of readerView.automations) expect(item).toMatchObject({ can_pause: false, can_stop: false, can_change_schedule: false, can_check_now: false });
  expect((await setStatus(own.digest_id, "paused")).statusCode).toBe(409);
  // Nor through the owner's personal digest commands: a Project rule is not the mailbox owner's to pause or end.
  const ownerEnd = await action("source.gmail.digest.end", { digest_id: own.digest_id });
  expect(ownerEnd.statusCode, ownerEnd.body).toBe(409);
  expect(ownerEnd.json().error.metadata.code).toBe("gmail_project_rule_not_personal");
  expect((await rule(own.digest_id)).status).toBe("active");

  // An editor (current, under a future-scope offer) sets up an independent second rule on the same offer and manages both.
  as(peer);
  const second = await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"], fallback_check: daily("08:00") }));
  expect(second.state).toBe("created");
  expect(second.digest_id).not.toBe(own.digest_id);
  const editorView = await list();
  const ids = editorView.automations.map((a: { digest_id: string }) => a.digest_id).sort();
  expect(ids).toEqual([own.digest_id, second.digest_id].sort());
  for (const item of editorView.automations) expect(item).toMatchObject({ ownership: "project", can_pause: true, can_stop: true, can_change_schedule: true, can_check_now: true });
  expect(JSON.stringify(editorView)).not.toContain("reader@gmail.example");

  // A viewer sees the Project's rules but changes nothing, with a reason and next step.
  as(viewer);
  const viewerView = await list();
  expect(viewerView.automations).toHaveLength(2);
  for (const item of viewerView.automations) expect(item).toMatchObject({ can_pause: false, can_stop: false, can_change_schedule: false, can_check_now: false, authority: { manage: { allowed: false } } });
  const refused = await setStatus(own.digest_id, "paused");
  expect(refused.statusCode).toBe(409);
  expect(refused.json().error.metadata.code).toBe("gmail_digest_project_edit_required");
  expect((await action("source.gmail.application_updates.project_check_now", { project_id: project, digest_id: own.digest_id })).statusCode).toBe(409);
  // The viewer reads none of the reader's own mailbox.
  expect((await app.inject({ method: "GET", url: "/api/v1/sources/gmail/connections" })).body).not.toContain("reader@gmail.example");

  // A manual check runs once and moves no scheduled slot; without Gmail push it says so.
  as(peer);
  const before = (await rule(second.digest_id)).catch_up_next_at;
  const checked = await ok(action("source.gmail.application_updates.project_check_now", { project_id: project, digest_id: second.digest_id }));
  expect(checked).toMatchObject({ state: "requested", push_configured: false, explanation: expect.stringContaining("not configured") });
  expect(await rule(second.digest_id)).toMatchObject({ catch_up_next_at: before, updated_by_user_id: peer });
  expect((await rule(second.digest_id)).run_requested_at).not.toBeNull();
  // The heartbeat runs it once (a real check stage: started with its trigger) and the next slot stays put. The request
  // stands, marked as the check now running, until that check finishes; the heartbeat starts nothing more meanwhile.
  expect(await startDueApplicationCatchUps(db.pool)).toBe(1);
  const ran = (await db.pool.query(`SELECT catch_up_next_at,catch_up_started_at,run_requested_at,catch_up_trigger FROM gmail_digests WHERE id=$1`, [second.digest_id])).rows[0];
  expect(ran).toMatchObject({ catch_up_next_at: before, catch_up_trigger: "manual" });
  expect(ran.catch_up_started_at).not.toBeNull();
  expect(new Date(ran.run_requested_at).getTime()).toBe(new Date(ran.catch_up_started_at).getTime());
  expect(await startDueApplicationCatchUps(db.pool)).toBe(0);
  expect((await db.pool.query(`SELECT trigger_source,stage FROM work_run_records WHERE item_id=$1 AND run_key LIKE 'gmail_catch_up:%'`, [second.digest_id])).rows)
    .toEqual([{ trigger_source: "manual", stage: "started" }]);

  // The reader disconnects: what depends on the mailbox waits, the rules and the offer stay; the schedule can still change.
  as(reader);
  expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  for (const id of [own.digest_id, second.digest_id]) expect(await rule(id)).toMatchObject({ status: "active", waiting_on: "gmail_connection_unavailable", consent_status: "revoked" });
  expect((await db.pool.query(`SELECT status FROM project_resource_grants WHERE id=$1`, [offer.grant.grant_id])).rows[0].status).toBe("active");
  expect(await startGmailDigestDelivery(db.pool, config, own.digest_id)).not.toBe("started");
  as(peer);
  expect(await ok(action("source.gmail.application_updates.project_set_schedule", { project_id: project, digest_id: own.digest_id, fallback_check: daily("10:15") }))).toMatchObject({ changed: true });
  expect(await ok(action("source.gmail.application_updates.project_check_now", { project_id: project, digest_id: own.digest_id }))).toMatchObject({ state: "waiting" });
  // The editor pauses the second one meanwhile: a pause outlives the reconnect.
  await ok(setStatus(second.digest_id, "paused"));

  // The same account comes back: the waiting rules re-confirm on the live offer and resume on their latest configuration.
  as(reader);
  await connect();
  expect(await rule(own.digest_id)).toMatchObject({ status: "active", waiting_on: null, consent_status: "active" });
  expect(await rule(second.digest_id)).toMatchObject({ status: "paused", waiting_on: null });
  expect((await db.pool.query(`SELECT local_time FROM gmail_digests WHERE id=$1`, [own.digest_id])).rows[0].local_time).toMatch(/^10:15/);

  // An editor stops a rule: it ends for good, its results stay, and nothing (a reconnect included) revives it.
  as(peer);
  expect(await ok(setStatus(own.digest_id, "stopped"))).toMatchObject({ status: "ended" });
  expect(await rule(own.digest_id)).toMatchObject({ status: "ended", last_error_code: "gmail_project_rule_stopped" });
  expect((await list()).automations.map((a: { digest_id: string }) => a.digest_id)).toEqual([second.digest_id]);
  expect((await setStatus(own.digest_id, "active")).statusCode).toBe(404);
  as(reader);
  await connect();
  expect((await rule(own.digest_id)).status).toBe("ended");
  expect((await rule(second.digest_id)).status).toBe("paused");
});

it("ADR 0040 automation center: the Space-wide view lists every Project rule the person may read — its editors manage it with its next check and history, a reader gets the safe state only, nobody outside sees it, leaving the Project removes it at once, pages never repeat it, and no mailbox detail leaks", async () => {
  const reader = randomUUID(), viewer = randomUUID(), outsider = randomUUID();
  for (const user of [reader, viewer, outsider]) await seedSpaceMember(db.pool, { space, user });
  for (const [user, role] of [[reader, "viewer"], [viewer, "viewer"]] as const)
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), space, project, user, role]);
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, reader, {}));
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  as(reader);
  google.profileEmail = "center-owner@gmail.example";
  const mailbox = await connect();
  await ownerConversation(undefined, reader);
  await mainlineConversation();
  as(reader);
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"], member_scope: "future" }));
  as(peer);
  const digest = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"],
    fallback_check: { mode: "daily", local_time: "07:30", time_zone: "Europe/Berlin" } }))).digest_id as string;
  // One recorded check so there is a history to show (or withhold).
  const { workRunStarted, workRunFinished } = await import("../src/modules/access/workRuns.js");
  await workRunStarted(db.pool, { spaceId: space, category: "gmail_application_update", itemId: digest, trigger: "manual", runKey: "center:1" });
  await workRunFinished(db.pool, { spaceId: space, category: "gmail_application_update", itemId: digest, trigger: "manual", runKey: "center:1", outcome: "no_match" });

  const mine = async (user: string, input: Record<string, unknown> = {}) => {
    as(user);
    const items: any[] = [];
    let cursor: string | undefined;
    do {
      const { operationRuntime } = await import("../src/modules/systemActions/operations/runtime.js");
      const { sessionActor } = await import("../src/modules/systemActions/operations/actor.js");
      const result = await (await operationRuntime(config)).execute("monitoring.status.mine", { categories: ["gmail_application_update"], limit: 1, ...input, ...(cursor ? { cursor } : {}) },
        sessionActor({ spaceId: space, userId: user }), randomUUID(), randomUUID());
      expect(result.http_status, JSON.stringify(result.body)).toBe(200);
      const out = (result.body as { data: { items: any[]; next_cursor: string | null } }).data;
      items.push(...out.items);
      cursor = out.next_cursor ?? undefined;
    } while (cursor);
    return items;
  };
  const listed = async (user: string, input: Record<string, unknown> = {}) => (await mine(user, input)).filter((item) => item.id === digest);

  // The editor who is not the mailbox's owner: in the Space-wide view, once, with the Project's name, managing it, its
  // next missed-mail check (the Project's own schedule) and its history — and no address of the owner's mailbox.
  const [editorView, ...again] = await listed(peer);
  expect(again).toEqual([]);
  expect(editorView).toMatchObject({ owner: "other", work: { ownership: "project", can_manage: true, has_schedule: true, project_id: project } });
  expect(editorView.project_name).toBeTruthy();
  expect(editorView.next_run_at).not.toBeNull();
  expect(editorView.work.history).toHaveLength(1);
  expect(JSON.stringify(editorView)).not.toContain("center-owner@gmail.example");
  // The Project's own view lists it the same way.
  expect(await listed(peer, { project_id: project })).toHaveLength(1);
  // Another reader of the Project: the safe state and result only — no history, no time rule, nothing to do.
  const [readerView] = await listed(viewer);
  expect(readerView.work).toMatchObject({ can_manage: false, operations: [], history: [], schedule: null, has_schedule: true });
  expect(readerView.work.verification).toBe("checked_no_match");
  expect(JSON.stringify(readerView)).not.toContain("center-owner@gmail.example");
  // Nobody outside the Project, whether or not anything was ever posted to them.
  expect(await listed(outsider)).toEqual([]);
  // Leaving the Project removes it from the Space-wide view at once (no notice or mailbox owner involved).
  await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, viewer]);
  expect(await listed(viewer)).toEqual([]);
  // The mailbox's owner still sees it once (as their own mailbox's rule), never twice.
  expect(await listed(reader)).toHaveLength(1);
});

it("ADR 0040 §4–5 negatives: one basis at every step — expiry needs no heartbeat, a narrowed or re-targeted offer stops the rule, a write never falls back to the owner's edit right, a revocation outranks a disconnect, a run fault outlives a reconnect, a rebind takes no task beyond the cap, forgetting ends the offer, an approved one-off request runs without a standing offer", async () => {
  const reader = randomUUID();
  await seedSpaceMember(db.pool, { space, user: reader });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, reader]);
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, reader, {}));
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  as(reader);
  google.profileEmail = "basis@gmail.example";
  const mailbox = await connect();
  await ownerConversation(undefined, reader);
  await mainlineConversation();
  const rules = await import("../src/modules/sources/gmail/gmailProjectRules.js");
  const { gmailSyncWantedSql } = await import("../src/modules/sources/gmail/gmailSyncRequests.js");
  const row = async (id: string) => (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [id])).rows[0];
  const state = async (id: string) => { const r = await row(id); return { status: r.status, waiting_on: r.waiting_on, last_error_code: r.last_error_code }; };
  const basis = async (id: string) => rules.projectRuleBasis(db.pool, await row(id));
  const syncWanted = async () => (await db.pool.query(`SELECT ${gmailSyncWantedSql("$1")} AS wanted`, [mailbox])).rows[0].wanted as boolean;
  const offerOf = async () => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0];
  const save = async (extra: Record<string, unknown>) => {
    as(reader);
    const live = await offerOf();
    return ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
      member_scope: "future", ...(live ? { grant_id: live.id, expected_revision: live.revision } : {}), ...extra }));
  };
  const create = async (input: Record<string, unknown> = {}) => { as(peer); return ok(action("source.gmail.application_updates.project_create", { project_id: project, ...input })); };
  const setStatus = (digest_id: string, status: string) => action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id, status });

  await save({ max_tasks: 3 });
  const a = (await create({ effects: ["interview"] })).digest_id as string;
  const b = (await create({ effects: ["interview"] })).digest_id as string;
  expect(await basis(a)).toEqual({ ok: true });
  expect(await syncWanted()).toBe(true);

  // Expiry takes effect at once, with no heartbeat in between: no check, no run start, the rule waits for an editor.
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [(await offerOf()).id]);
  expect(await basis(b)).toMatchObject({ ok: false, reason: "resource_authorization_expired" });
  as(peer);
  expect(await ok(action("source.gmail.application_updates.project_check_now", { project_id: project, digest_id: b }))).toMatchObject({ state: "waiting" });
  expect((await row(b)).run_requested_at).toBeNull();
  // The mailbox itself reads nothing for a rule the work decision refuses (ADR 0040): both stand on the expired offer, so
  // its check parks with no rule to read for.
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds' WHERE id=$1`, [a]);
  deliver({ at: Math.floor(Date.now() / 1000) * 1000 - 50_000 });
  expect(await syncGmailMailbox(config, db.pool, mailbox)).toMatchObject({ status: "idle" });
  expect(await startGmailDigestDelivery(db.pool, config, a)).not.toBe("started");
  expect(await state(a)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  expect(await runningDelivery(a)).toBeUndefined();

  // A fresh offer: an editor resumes A on it; B was never suspended and stands on the expired grant's ended use.
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [(await offerOf())?.id ?? ""]);
  if (!await offerOf()) await save({ max_tasks: 3 });
  as(peer);
  if ((await row(b)).status === "paused") await ok(setStatus(b, "active"));
  await ok(setStatus(a, "active"));
  expect(await state(a)).toEqual({ status: "active", waiting_on: null, last_error_code: null });

  // The offer re-targets another Agent: the rule no longer stands on it (the mail is read only by the Agent its owner chose).
  const offer = await offerOf();
  await db.pool.query(`UPDATE project_resource_grants SET execution=jsonb_set(execution,'{agent_id}',to_jsonb($2::text)) WHERE id=$1`, [offer.id, randomUUID()]);
  expect(await basis(a)).toMatchObject({ ok: false, reason: "outside_authorized_scope", code: "grant_execution_changed" });
  await db.pool.query(`UPDATE project_resource_grants SET execution=$2::jsonb WHERE id=$1`, [offer.id, JSON.stringify(offer.execution)]);
  expect(await basis(a)).toEqual({ ok: true });

  // A running delivery may write only on its rule's basis: narrowed underneath it (before any save reached it), its fact
  // is refused even though its mailbox owner can now edit the Project — and never for another Project.
  await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [project, reader]);
  await newMail(mailbox, a, 1);
  expect(await startGmailDigestDelivery(db.pool, config, a)).toBe("started");
  const running = await runningDelivery(a);
  const runActor = { space_id: space, run_id: running.run_id, on_behalf_of_user_id: reader };
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, project)).toBe("admitted");
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, randomUUID())).toBe("refused");
  await db.pool.query(`UPDATE project_resource_grants SET outputs=ARRAY['deadline']::varchar[] WHERE id=$1`, [offer.id]);
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, project)).toBe("refused");
  // Outputs back to none named mean the standard ones (which cover `interview`): it may write again.
  await db.pool.query(`UPDATE project_resource_grants SET outputs=NULL WHERE id=$1`, [offer.id]);
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, project)).toBe("admitted");
  // An archived Project reads and writes nothing more: the basis refuses, the running delivery may not write.
  await db.pool.query(`UPDATE projects SET status='archived',archived_at=now() WHERE id=$1`, [project]);
  expect(await basis(a)).toMatchObject({ ok: false, reason: "project_not_active" });
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, project)).toBe("refused");
  await db.pool.query(`UPDATE projects SET status='active',archived_at=NULL WHERE id=$1`, [project]);
  expect(await rules.projectRuleWriteAdmitted(db.pool, runActor, project)).toBe("admitted");
  await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [project, reader]);

  // A run fault outlives a disconnect and reconnect: the rule comes back paused for its reason, and no editor resumes past it.
  await db.pool.query(`UPDATE gmail_digests SET status='paused',last_error_code='gmail_digest_runtime_changed' WHERE id=$1`, [b]);
  as(reader);
  expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  expect(await state(b)).toEqual({ status: "paused", waiting_on: rules.WAIT_CONNECTION, last_error_code: "gmail_digest_runtime_changed" });
  // Waiting rules ask for no mailbox sync.
  expect(await syncWanted()).toBe(false);
  await connect();
  expect(await state(b)).toEqual({ status: "paused", waiting_on: null, last_error_code: "gmail_digest_runtime_changed" });
  expect(await state(a)).toMatchObject({ status: "active", waiting_on: null });
  as(peer);
  const pastFault = await setStatus(b, "active");
  expect(pastFault.statusCode).toBe(409);
  expect(pastFault.json().error.metadata.code).toBe("gmail_digest_owner_card_required");
  await db.pool.query(`UPDATE gmail_digests SET last_error_code=NULL WHERE id=$1`, [b]);

  // A revocation outranks a later disconnect: the reconnect that follows revives nothing.
  as(reader);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: (await offerOf()).id }));
  expect(await state(a)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  expect(await state(a)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  await connect();
  expect(await state(a)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  expect(await state(b)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });

  // A new offer limited to one task: resuming takes a task each, and the second is refused — no quota is borrowed.
  await save({ max_tasks: 1 });
  as(peer);
  await ok(setStatus(a, "active"));
  const overCap = await setStatus(b, "active");
  expect(overCap.statusCode).toBe(409);
  expect(overCap.json().error.metadata.code).toBe("gmail_resource_authorization_ended");
  expect(await state(b)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });

  // An offer naming its members binds the Project's owner level too: the Space owner, not named, manages none of its rules.
  await save({ member_scope: "selected", member_user_ids: [peer], max_tasks: 1 });
  as(owner);
  const ownerLevel = await setStatus(a, "paused");
  expect(ownerLevel.statusCode).toBe(409);
  expect(ownerLevel.json().error.metadata.code).toBe("work_outside_authorized_scope");
  expect((await row(a)).status).toBe("active");

  // The owner's approval of one request is its own basis: with no standing offer, the rule it set up still runs and writes.
  const use = (await db.pool.query(`SELECT id FROM project_resource_grant_uses WHERE subject_id=$1 AND status='active'`, [a])).rows[0];
  await db.pool.query(`UPDATE project_resource_grant_uses SET grant_id=NULL,request_proposal_id=$2 WHERE id=$1`, [use.id, randomUUID()]);
  as(reader);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: (await offerOf()).id }));
  expect(await offerOf()).toBeUndefined();
  expect(await basis(a)).toEqual({ ok: true });
  const { admitGrantedApplicationRun } = await import("../src/modules/sources/gmail/gmailGrantedApplicationUpdates.js");
  const current = await row(a);
  expect(await withTransaction(db.pool, (tx) => admitGrantedApplicationRun(tx, current))).toMatchObject({ state: "admitted", use: { id: use.id } });
  expect(await state(a)).toMatchObject({ status: "active", waiting_on: null });

  // Forgetting the mailbox ends what stands on it: nothing waits for a reconnect that cannot come.
  expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200);
  const forgot = await app.inject({ method: "DELETE", url: `/api/v1/sources/gmail/connections/${mailbox}`, headers: { "idempotency-key": randomUUID() } });
  expect(forgot.statusCode, forgot.body).toBeLessThan(300);
  // The mailbox's own rows go with it; the Project's rules on it end and stay as the Project's record, detached from it
  // (stage-1 follow-up of ADR 0040 §4); its offers and uses end first, recorded, never left active.
  expect(await row(a)).toMatchObject({ status: "ended", last_error_code: rules.PROJECT_RULE_MAILBOX_FORGOTTEN, gmail_connection_id: null });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE subject_id=ANY($1::varchar[]) AND status='active'`, [[a, b]])).rows[0].n).toBe(0);
});

it("ADR 0040 stage-1 follow-ups: a run fault outlives a resume asked while disconnected; an offer that expires mid-round stops the next send and keeps no flag; approvals recheck under the creation's locks — a narrowed, revoked or concurrently revoked offer never becomes a standalone approval, a departed requester or Agent or an offer expired since applies nothing; the same or less of an approval is no new ask; an Agent/model change stops the rule at once and an editor's resume adopts it; forgetting the mailbox keeps the Project's record without its mail", async () => {
  const mailbox = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const first = await ownerConversation();
  const mainline = await mainlineConversation();
  const rules = await import("../src/modules/sources/gmail/gmailProjectRules.js");
  const { continueApprovedRequest } = await import("../src/modules/projectResources/requestAppliers.js");
  const row = async (id: string) => (await db.pool.query(`SELECT d.*,g.status AS consent_status FROM gmail_digests d LEFT JOIN plugin_data_grants g ON g.id=d.grant_id WHERE d.id=$1`, [id])).rows[0];
  const state = async (id: string) => { const r = await row(id); return { status: r.status, waiting_on: r.waiting_on, last_error_code: r.last_error_code }; };
  const offerOf = async () => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0];
  const save = async (extra: Record<string, unknown>) => {
    as(owner);
    const live = await offerOf();
    return ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
      member_scope: "future", read_scope: { mail: "inbox" }, outputs: ["interview", "deadline"], ...(live ? { grant_id: live.id, expected_revision: live.revision } : {}), ...extra }));
  };
  const create = async (input: Record<string, unknown> = {}) => { as(peer); return ok(action("source.gmail.application_updates.project_create", { project_id: project, ...input })); };
  const setStatus = (digest_id: string, status: string) => action("source.gmail.application_updates.project_set_status", { project_id: project, digest_id, status });
  const change = (digest_id: string, input: Record<string, unknown>) => action("source.gmail.application_updates.project_change", { project_id: project, digest_id, ...input });
  const disconnect = async () => { as(owner); expect((await app.inject({ method: "POST", url: `/api/v1/sources/gmail/connections/${mailbox}/disconnect`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).toBe(200); };
  const usesOf = async (requestId: string) => (await db.pool.query(`SELECT * FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [requestId])).rows;
  const refusal = (response: { statusCode: number; json(): any }) => [response.statusCode, response.json().error?.metadata?.code];
  await save({});
  // The offering member who edits the Project may set rules up on their own offer (the page's list follows `can_use`).
  const grantList = async () => ok(app.inject({ method: "GET", url: `/api/v1/queries/project.resource_grant.list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` }));
  as(owner);
  expect((await grantList()).grants).toEqual([expect.objectContaining({ mine: true, can_use: true, unavailable_reason: null, resource_label: expect.stringMatching(/^Gmail \(owner@gmail\.example\) · [0-9a-f]{6}$/) })]);

  // 1. A run fault outlives a resume an editor asks for while the mailbox is disconnected, and the reconnect after it.
  const faulty = (await create({ effects: ["interview"] })).digest_id as string;
  await db.pool.query(`UPDATE gmail_digests SET status='paused',last_error_code='gmail_digest_runtime_changed' WHERE id=$1`, [faulty]);
  await disconnect();
  expect(await state(faulty)).toEqual({ status: "paused", waiting_on: rules.WAIT_CONNECTION, last_error_code: "gmail_digest_runtime_changed" });
  as(peer);
  expect(refusal(await setStatus(faulty, "active"))).toEqual([409, "gmail_digest_owner_card_required"]);
  as(owner);
  await connect();
  expect(await state(faulty)).toEqual({ status: "paused", waiting_on: null, last_error_code: "gmail_digest_runtime_changed" });
  as(peer);
  await ok(setStatus(faulty, "stopped"));

  // 2. An offer that expires by the clock in the middle of a round: the next Gmail send is refused (no heartbeat ran), a
  // new read fetches nothing, and nothing is kept for review — while the same flag on the live offer is only "unknown".
  const live = (await create({ effects: ["interview"] })).digest_id as string;
  // The mailbox owner's own Agent turn lists a Project rule on their mailbox only as the Project's (content-free, with a
  // stable mailbox marker and the turn's Agent in its decisions), never among their own rules with per-message outcomes.
  const listedOwn = (await listGmailApplicationUpdates(db.pool, config, first.run, space)).modelResult as { automations: { digest_id: string }[]; project_automations?: Record<string, unknown>[] };
  expect(listedOwn.automations.map((a) => a.digest_id)).not.toContain(live);
  const listedRule = listedOwn.project_automations?.find((a) => a.digest_id === live);
  expect(listedRule).toMatchObject({ ownership: "project", mine: true, mailbox_tag: expect.stringMatching(/^[0-9a-f]{6}$/) });
  expect(listedRule).not.toHaveProperty("mail_items");
  expect(listedRule).not.toHaveProperty("recent");
  expect(JSON.stringify(listedOwn.project_automations)).not.toContain("owner@gmail.example");
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '90 seconds' WHERE id=$1`, [live]);
  const now = Math.floor(Date.now() / 1000) * 1000;
  const m1 = deliver({ at: now - 40_000 }), m2 = deliver({ at: now - 30_000 });
  expect(await syncGmailMailbox(config, db.pool, mailbox)).toMatchObject({ status: "synced" });
  expect((await items(live)).map((item) => item.google_message_id).sort()).toEqual([m1.id, m2.id].sort());
  expect(await startGmailDigestDelivery(db.pool, config, live)).toBe("started");
  const round = await runningDelivery(live);
  const launched = await launch(first.run, round.run_id, first.hostId);
  const offerId = (await offerOf()).id as string;
  let sends = 0;
  beforeGoogle = async (url) => {
    if (!/\/messages\/[0-9a-f]+$/.test(new URL(url).pathname)) return;
    if (++sends === 1) await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [offerId]);
  };
  try {
    const read = await launched.call("source.gmail.digest.read", {});
    expect(read.httpStatus, JSON.stringify(read.body)).toBe(409);
    expect(sends).toBe(1);
    sends = 0;
    expect((await launched.call("source.gmail.digest.read", {})).httpStatus).toBeGreaterThanOrEqual(400);
    expect(sends).toBe(0);
  } finally { beforeGoogle = null; }
  const flag = async () => JSON.stringify(await launched.tool("source.gmail.application_updates.flag", { message_id: m1.id, reason: "unclear_fact" }));
  expect(await flag()).toContain("gmail_digest_unavailable");
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [offerId]);
  expect(await flag()).toContain("gmail_digest_message_unknown");
  expect((await items(live)).every((item) => item.status === "pending")).toBe(true);
  as(peer);
  await ok(setStatus(live, "stopped"));

  // 3. Approvals land only on the offer they were an exception to, as it was.
  const askSent = async () => {
    const asked = await create({ effects: ["interview"], include_sent: true });
    expect(asked).toMatchObject({ state: "requested", exceeded: ["read_scope"] });
    const payload = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [asked.request_id])).rows[0].payload_json;
    expect(payload).toMatchObject({ grant_id: (await offerOf()).id, grant_revision: (await offerOf()).revision });
    return asked.request_id as string;
  };
  // Narrowed after the ask: nothing is applied, nothing is set up standing on the approval alone.
  const narrowed = await askSent();
  await save({ outputs: ["interview"] });
  as(owner);
  expect(refusal(await accept(narrowed))).toEqual([409, "project_resource_grant_changed"]);
  expect(await usesOf(narrowed)).toEqual([]);
  // Revoked after the ask: the same — a revoked offer is never read as "no offer".
  const revokedAsk = await askSent();
  as(owner);
  await ok(action("project.resource_grant.revoke", { project_id: project, grant_id: (await offerOf()).id }));
  expect(refusal(await accept(revokedAsk))).toEqual([409, "project_resource_grant_changed"]);
  expect(await usesOf(revokedAsk)).toEqual([]);
  // The requester no longer edits the Project: nothing applied.
  await save({});
  const leaving = await askSent();
  await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  as(owner);
  expect(refusal(await accept(leaving))).toEqual([409, "project_resource_requester_unavailable"]);
  await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [project, peer]);
  // The Agent that asked is no longer one of the Project's: nothing applied.
  const second = await ownerConversation(first.hostId);
  const turn = await memberTurn(second.run, peer, mainline.session, ["source.gmail.application_updates.project_create"]);
  as(peer);
  const viaAgent = await toolCall(await loadRunRow(turn.id), "source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"], include_sent: true }) as OperationToolResponse;
  expect(viaAgent.httpStatus, JSON.stringify(viaAgent.body)).toBe(200);
  const agentAsk = (viaAgent.body as { data: { request_id: string } }).data.request_id;
  const links = new PgProjectAgentRepository(db.pool);
  const link = await links.activeLink({ spaceId: space, projectId: project, agentId: second.agent });
  await links.markRemoved({ spaceId: space, linkId: link!.id });
  as(owner);
  expect(refusal(await accept(agentAsk))).toEqual([409, "work_agent_not_admitted"]);
  expect(await usesOf(agentAsk)).toEqual([]);
  await links.upsertActive({ spaceId: space, projectId: project, agentId: second.agent, userId: owner });

  // An approval and a revocation at once serialize on the offer: either the approval is refused, or the rule it set up
  // is suspended with the offer — never a rule running on a revoked offer, never one standing on the approval alone.
  const raced = await askSent();
  as(owner);
  const [approval, revocation] = await Promise.all([accept(raced), action("project.resource_grant.revoke", { project_id: project, grant_id: (await offerOf()).id })]);
  expect(revocation.statusCode, revocation.body).toBe(200);
  const racedUses = await usesOf(raced);
  if (approval.statusCode === 200) {
    expect(racedUses).toHaveLength(1);
    expect(racedUses[0]).toMatchObject({ status: "ended" });
    expect(await state(racedUses[0].subject_id)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  } else {
    expect(refusal(approval)).toEqual([409, "project_resource_grant_changed"]);
    expect(racedUses).toEqual([]);
  }

  // Approved on a live offer: the rule stands on that offer; a replay applies nothing again; an owner's later change of the
  // offer re-decides the exception against it.
  await save({});
  const approvedAsk = await askSent();
  as(owner);
  expect((await accept(approvedAsk)).statusCode).toBeLessThan(300);
  const [approvedUse] = await usesOf(approvedAsk);
  expect(approvedUse).toMatchObject({ status: "active", grant_id: (await offerOf()).id });
  const exception = approvedUse.subject_id as string;
  expect(await rules.projectRuleBasis(db.pool, await row(exception))).toEqual({ ok: true });
  const payload = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [approvedAsk])).rows[0].payload_json;
  expect(await withTransaction(db.pool, (tx) => continueApprovedRequest(tx, config, approvedAsk, space, owner, payload, projectResourceRequestCommands))).toEqual({ digest_id: exception, project_id: project });
  expect(await usesOf(approvedAsk)).toHaveLength(1);

  // 4. The same or less of what the owner approved is no new ask; more of it is.
  as(peer);
  expect(await ok(change(exception, { include_sent: true }))).toMatchObject({ state: "unchanged" });
  expect(await ok(change(exception, { effects: ["deadline", "interview"] }))).toMatchObject({ state: "changed", request_id: null });
  expect(await ok(change(exception, { effects: ["interview"] }))).toMatchObject({ state: "changed", request_id: null });
  expect(await ok(change(exception, { effects: ["interview", "offer"] }))).toMatchObject({ state: "requested", exceeded: ["output"] });
  expect(await row(exception)).toMatchObject({ effects: ["interview"], status: "active" });
  // The owner narrows the offer to its outputs only: the exception (sent mail on an inbox offer) no longer stands on it.
  await save({ outputs: ["interview"] });
  expect(await state(exception)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  expect((await row(exception)).consent_status).toBe("revoked");

  // An offer that expires by the clock after the ask (no heartbeat ran): the approval is refused, never turned into a
  // standalone one on the owner's default Agent.
  await save({ outputs: ["interview", "deadline"], read_scope: { mail: "inbox_and_sent" }, execution_agent_id: second.agent });
  const expiringAsk = await create({ effects: ["interview", "offer"] });
  expect(expiringAsk).toMatchObject({ state: "requested", exceeded: ["output"] });
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=now()-interval '1 second' WHERE id=$1`, [(await offerOf()).id]);
  as(owner);
  expect(refusal(await accept(expiringAsk.request_id))).toEqual([409, "project_resource_grant_changed"]);
  expect(await usesOf(expiringAsk.request_id)).toEqual([]);

  // 5. The owner names another Agent on the offer: a rule on it stops at once (its round in flight too, its consent ends);
  // an editor's explicit resume puts it on the new Agent, keeping its schedule and history. A reconnect would not.
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE resource_id=$1`, [mailbox]);
  if (!await offerOf()) await save({ read_scope: { mail: "inbox_and_sent" }, execution_agent_id: second.agent });
  const moved = (await create({ effects: ["interview"], fallback_check: { mode: "daily", local_time: "06:30", time_zone: "UTC" } })).digest_id as string;
  expect((await row(moved)).agent_id).toBe(second.agent);
  await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '90 seconds' WHERE id=$1`, [moved]);
  deliver({ at: Math.floor(Date.now() / 1000) * 1000 - 20_000 });
  expect(await syncGmailMailbox(config, db.pool, mailbox)).toMatchObject({ status: "synced" });
  expect(await startGmailDigestDelivery(db.pool, config, moved)).toBe("started");
  const rounds = (await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [moved])).rows[0].n;
  await save({ read_scope: { mail: "inbox_and_sent" }, execution_agent_id: first.agent });
  expect(await state(moved)).toMatchObject({ status: "paused", waiting_on: rules.WAIT_AUTHORIZATION });
  expect(await runningDelivery(moved)).toBeUndefined();
  expect((await row(moved)).consent_status).toBe("revoked");
  as(peer);
  await ok(setStatus(moved, "active"));
  expect(await row(moved)).toMatchObject({ status: "active", waiting_on: null, agent_id: first.agent, consent_status: "active", local_time: "06:30" });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [moved])).rows[0].n).toBe(rounds);
  expect(await rules.projectRuleBasis(db.pool, await row(moved))).toEqual({ ok: true });

  // 6. Forgetting the mailbox: the Project keeps each rule's record (ended, detached) and its results; the owner's mail
  // it kept is gone, its consents and uses end, and the same account connecting again revives nothing.
  await disconnect();
  as(owner);
  const forgot = await app.inject({ method: "DELETE", url: `/api/v1/sources/gmail/connections/${mailbox}`, headers: { "idempotency-key": randomUUID() } });
  expect(forgot.statusCode, forgot.body).toBeLessThan(300);
  for (const id of [moved, live, exception]) expect(await row(id)).toMatchObject({ status: "ended", gmail_connection_id: null, grant_id: null, ownership: "project" });
  expect((await row(moved)).last_error_code).toBe(rules.PROJECT_RULE_MAILBOX_FORGOTTEN);
  expect((await row(live)).last_error_code).toBe(rules.PROJECT_RULE_STOPPED);
  // The Project still sees each rule's record, ended and why, though its mailbox is gone (no join on the connection drops
  // it), with no address, time or count; for a reader as for the former mailbox owner.
  for (const viewer of [owner, peer]) {
    as(viewer);
    const listed = await ok(app.inject({ method: "GET", url: `/api/v1/queries/source.gmail.application_updates.project_list?input=${encodeURIComponent(JSON.stringify({ project_id: project }))}` }));
    const ended = (listed.ended as { digest_id: string; ownership?: string; reason: string; action: string }[]).filter((item) => [moved, live, exception].includes(item.digest_id));
    expect(ended.map((item) => item.digest_id).sort()).toEqual([moved, live, exception].sort());
    expect(ended.every((item) => item.ownership === "project" && item.action === "stopped")).toBe(true);
    expect(ended.find((item) => item.digest_id === moved)!.reason).toBe("gmail_mailbox_forgotten");
    expect(JSON.stringify(listed)).not.toContain("owner@gmail.example");
  }
  as(owner);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_mail_items WHERE digest_id=ANY($1::varchar[])`, [[moved, live]])).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1 AND message_ids IS NOT NULL`, [moved])).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digest_deliveries WHERE digest_id=$1`, [moved])).rows[0].n).toBe(rounds);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM project_resource_grant_uses WHERE subject_id=ANY($1::varchar[]) AND status='active'`, [[moved, exception]])).rows[0].n).toBe(0);
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM plugin_data_grants WHERE connection_id=$1 AND status='active'`, [mailbox])).rows[0].n).toBe(0);
  const back = await connect();
  expect(back).not.toBe(mailbox);
  expect(await state(moved)).toMatchObject({ status: "ended" });
  expect((await db.pool.query(`SELECT count(*)::int AS n FROM gmail_digests WHERE gmail_connection_id=$1`, [back])).rows[0].n).toBe(0);
});

it("ADR 0040 approved expiry: an exception asked against an offer the clock expired (the sweep skipped its locked row) applies only on that offer unedited — an Agent change or narrowing before it expired, with or without the request's recorded revision, refuses; a task cap reached since refuses with nothing written; an unchanged expired offer stands on the approval with the Agent it named", async () => {
  const mailbox = await connect();
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  const first = await ownerConversation();
  await mainlineConversation();
  const second = await ownerConversation(first.hostId);
  const offerRow = async (id: string) => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE id=$1`, [id])).rows[0];
  const liveOffer = async () => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0];
  const save = async (extra: Record<string, unknown>) => {
    as(owner);
    const live = await liveOffer();
    return (await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
      member_scope: "future", read_scope: { mail: "inbox" }, outputs: ["interview", "deadline"], execution_agent_id: first.agent,
      ...(live ? { grant_id: live.id, expected_revision: live.revision } : {}), ...extra }))).grant.grant_id as string;
  };
  const writes = async () => (await db.pool.query(`SELECT (SELECT count(*)::int FROM gmail_digests WHERE space_id=$1) AS digests,
      (SELECT count(*)::int FROM project_resource_grant_uses WHERE space_id=$1) AS uses`, [space])).rows[0];
  const expireByClock = (id: string) => db.pool.query(`UPDATE project_resource_grants SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [id]);
  /** An editor asks while the offer is past its expiry but still `active`: its row is locked, so the sweep (SKIP LOCKED) leaves it. */
  const askPastExpiry = async (grantId: string, exceeded: string[] = ["expired"]) => {
    await expireByClock(grantId);
    const holder = await db.pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(`SELECT 1 FROM project_resource_grants WHERE id=$1 FOR UPDATE`, [grantId]);
      as(peer);
      // `inject` dispatches only once awaited: start it now so it queues behind the held lock.
      const asking = Promise.resolve(action("source.gmail.application_updates.project_create", { project_id: project, grant_id: grantId, effects: ["interview"] }));
      let queued = false;
      for (let i = 0; i < 200; i++) {
        const waiting = (await db.pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()`)).rows[0].n;
        if (waiting) { queued = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await holder.query("COMMIT");
      expect(queued, (await asking).body).toBe(true);
      const asked = await ok(asking);
      expect(asked).toMatchObject({ state: "requested", exceeded });
      const payload = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [asked.request_id])).rows[0].payload_json;
      expect(payload).toMatchObject({ grant_id: grantId, grant_revision: (await offerRow(grantId)).revision });
      return asked.request_id as string;
    } finally { holder.release(); }
  };
  const refusal = (response: { statusCode: number; json(): any }) => [response.statusCode, response.json().error?.metadata?.code];
  const sweep = () => withTransaction(db.pool, (tx) => import("../src/modules/projectResources/grants.js").then((g) => g.expireDueProjectResourceGrants(tx)));
  const dropRevision = (requestId: string) => db.pool.query(`UPDATE proposals SET payload_json=payload_json-'grant_revision' WHERE id=$1`, [requestId]);
  const { listResourceRequests } = await import("../src/modules/projectResources/requests.js");
  /** What both sides see listed for these requests (no listing writes anything). */
  const listedAs = async (ids: string[]) => Promise.all([owner, peer].map(async (viewer) => {
    const listed = new Map((await listResourceRequests(db.pool, space, project, viewer)).map((r) => [r.request_id, r.status]));
    return ids.map((id) => listed.get(id));
  }));

  // 1. The owner names another Agent before the offer expires (an edit: a new revision); it then expires for real.
  const agentChanged = await save({});
  const agentAsk = await askPastExpiry(agentChanged);
  expect(await listedAs([agentAsk])).toEqual([["pending"], ["pending"]]);
  const unversionedAgentAsk = await askPastExpiry(agentChanged);
  await dropRevision(unversionedAgentAsk);
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [agentChanged]);
  await save({ execution_agent_id: second.agent });
  // Edited at the same mailbox generation: it can no longer be approved, so it no longer waits, before or after the sweep.
  expect(await listedAs([agentAsk])).toEqual([["expired"], ["expired"]]);
  await expireByClock(agentChanged);
  await sweep();
  expect(await offerRow(agentChanged)).toMatchObject({ status: "expired", end_reason: "grant_expired" });
  expect(await listedAs([agentAsk])).toEqual([["expired"], ["expired"]]);
  const before = await writes();
  as(owner);
  for (const ask of [agentAsk, unversionedAgentAsk]) expect(refusal(await accept(ask))).toEqual([409, "project_resource_grant_changed"]);
  expect(await writes()).toEqual(before);

  // 2. Narrowed (fewer outputs), then expired by the clock alone (still `active`, no sweep): refused as well.
  const narrowed = await save({});
  const narrowAsk = await askPastExpiry(narrowed);
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [narrowed]);
  await save({ outputs: ["deadline"] });
  await expireByClock(narrowed);
  expect(await listedAs([narrowAsk])).toEqual([["expired"], ["expired"]]);
  as(owner);
  expect(refusal(await accept(narrowAsk))).toEqual([409, "project_resource_grant_changed"]);
  expect(await writes()).toEqual(before);

  // 3. A task cap reached since the ask (a rule set up meanwhile, no edit of the offer): 409, nothing written.
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [narrowed]);
  const capped = await save({ outputs: ["interview", "deadline"], max_tasks: 1 });
  const capAsk = await askPastExpiry(capped);
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [capped]);
  as(peer);
  expect(await ok(action("source.gmail.application_updates.project_create", { project_id: project, grant_id: capped, effects: ["deadline"] }))).toMatchObject({ state: "created" });
  await expireByClock(capped);
  const full = await writes();
  as(owner);
  expect(refusal(await accept(capAsk))).toEqual([409, "project_resource_grant_changed"]);
  expect(await writes()).toEqual(full);

  // 4. Unchanged since the ask and expired (by the clock, or by the sweep): the approval is the basis, with the Agent the
  // offer named — never the owner's default. A request naming the offer without its revision is never approved on it.
  await db.pool.query(`UPDATE project_resource_grants SET expires_at=NULL WHERE id=$1`, [capped]);
  const kept = await save({ max_tasks: null, execution_agent_id: second.agent });
  const clockAsk = await askPastExpiry(kept);
  const sweptAsk = await askPastExpiry(kept);
  const unversionedAsk = await askPastExpiry(kept);
  await dropRevision(unversionedAsk);
  // Never listed as waiting for a decision, to either side, while the versioned ones are.
  expect(await listedAs([unversionedAsk, clockAsk])).toEqual([["expired", "pending"], ["expired", "pending"]]);
  as(owner);
  expect((await accept(clockAsk)).statusCode).toBeLessThan(300);
  await sweep();
  expect(await offerRow(kept)).toMatchObject({ status: "expired", end_reason: "grant_expired" });
  // An approved expiry still waits after the sweep ends the offer.
  expect(await listedAs([sweptAsk])).toEqual([["pending"], ["pending"]]);
  as(owner);
  expect((await accept(sweptAsk)).statusCode).toBeLessThan(300);
  const unversionedBefore = await writes();
  expect(refusal(await accept(unversionedAsk))).toEqual([409, "project_resource_grant_changed"]);
  expect(await writes()).toEqual(unversionedBefore);
  for (const ask of [clockAsk, sweptAsk]) {
    const uses = (await db.pool.query(`SELECT * FROM project_resource_grant_uses WHERE request_proposal_id=$1`, [ask])).rows;
    expect(uses).toEqual([expect.objectContaining({ status: "active", grant_id: null })]);
    expect((await db.pool.query(`SELECT agent_id FROM gmail_digests WHERE id=$1`, [uses[0].subject_id])).rows[0].agent_id).toBe(second.agent);
  }

  // 5. Two asks past the expiry of an offer capped at one task, neither approving the cap: the first approval takes the
  // offer's one task (its use names no offer, yet it counts), so the second — before or after the sweep ended the
  // offer's own uses — is refused with nothing written (only an ask whose `exceeded` names `max_tasks` may exceed it).
  await db.pool.query(`UPDATE project_resource_grant_uses SET status='ended',end_reason='test',ended_at=now() WHERE space_id=$1 AND status='active'`, [space]);
  await db.pool.query(`UPDATE project_resource_grants SET status='active',end_reason=NULL,ended_at=NULL,expires_at=NULL WHERE id=$1`, [kept]);
  const one = await save({ max_tasks: 1 });
  const askA = await askPastExpiry(one);
  const askB = await askPastExpiry(one);
  as(owner);
  expect((await accept(askA)).statusCode).toBeLessThan(300);
  const afterA = await writes();
  expect(refusal(await accept(askB))).toEqual([409, "project_resource_grant_changed"]);
  await sweep();
  expect(await offerRow(one)).toMatchObject({ status: "expired" });
  as(owner);
  expect(refusal(await accept(askB))).toEqual([409, "project_resource_grant_changed"]);
  expect(await writes()).toEqual(afterA);
  expect((await import("../src/modules/projectResources/grants.js").then((g) => g.grantUsage(db.pool, one))).tasks).toBe(1);
});

it("ADR 0040 §6 changes: within the offer a Project rule's change applies at once as a new version; beyond it only the difference goes to the owner while the old version keeps running; a stale approval never overwrites a later change; a retried approval applies once; the offer names the Agent that processes the mail", async () => {
  const reader = randomUUID();
  await seedSpaceMember(db.pool, { space, user: reader });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, reader]);
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, reader, {}));
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  as(reader);
  google.profileEmail = "change@gmail.example";
  const mailbox = await connect();
  await ownerConversation(undefined, reader);
  await mainlineConversation();
  const row = async (id: string) => (await db.pool.query(`SELECT * FROM gmail_digests WHERE id=$1`, [id])).rows[0];
  const offerOf = async () => (await db.pool.query(`SELECT * FROM project_resource_grants WHERE resource_id=$1 AND status='active'`, [mailbox])).rows[0];
  // The owner reads which of their Agents can process the mail, and names one on the offer.
  const listed = await ok(app.inject({ method: "GET", url: `/api/v1/queries/project.resource_grant.list?input=${encodeURIComponent(JSON.stringify({ project_id: project, include_options: true }))}` }));
  const option = listed.options.find((o: { resource_id: string }) => o.resource_id === mailbox);
  expect(option.execution_choices.length).toBeGreaterThan(0);
  const chosen = option.execution_choices[0].agent_id as string;
  const unknownAgent = await action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
    member_scope: "future", read_scope: { mail: "inbox" }, outputs: ["interview", "deadline"], execution_agent_id: randomUUID() });
  expect(unknownAgent.statusCode).toBe(409);
  expect(unknownAgent.json().error.metadata.code).toBe("gmail_digest_execution_unavailable");
  const saved = await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
    member_scope: "future", read_scope: { mail: "inbox" }, outputs: ["interview", "deadline"], execution_agent_id: chosen }));
  expect(saved.grant.execution_agent_id).toBe(chosen);
  // Editing other limits keeps the Agent and model it has (its rules are not moved to another one).
  const before = (await offerOf()).execution;
  await ok(action("project.resource_grant.save", { project_id: project, resource_kind: "gmail_mailbox", resource_id: mailbox, purposes: ["application_update"],
    member_scope: "future", read_scope: { mail: "inbox" }, outputs: ["interview", "deadline"], grant_id: (await offerOf()).id, expected_revision: (await offerOf()).revision }));
  expect((await offerOf()).execution).toEqual(before);

  as(peer);
  const digest = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, effects: ["interview"] }))).digest_id as string;
  expect((await row(digest)).agent_id).toBe(chosen);
  const change = (input: Record<string, unknown>, key = randomUUID()) => app.inject({ method: "POST", url: "/api/v1/actions/source.gmail.application_updates.project_change",
    headers: { "idempotency-key": key }, payload: { project_id: project, digest_id: digest, ...input } });

  // A reader cannot change it; nothing is asked of the owner either.
  as(reader);
  expect((await change({ effects: ["deadline"] })).statusCode).toBe(409);
  // Within the offer: a new version at once, the running round of the old one ends, the use's outputs follow.
  as(peer);
  const v1 = (await row(digest)).proposal_id;
  const within = await ok(change({ effects: ["deadline", "interview"] }));
  expect(within).toMatchObject({ state: "changed", request_id: null });
  const v2 = await row(digest);
  expect(v2.proposal_id).not.toBe(v1);
  expect(v2.effects).toEqual(["deadline", "interview"]);
  expect(v2.updated_by_user_id).toBe(peer);
  expect((await db.pool.query(`SELECT outputs FROM project_resource_grant_uses WHERE subject_id=$1 AND status='active'`, [digest])).rows[0].outputs).toEqual(["deadline", "interview"]);
  expect(await ok(change({ effects: ["interview", "deadline"] }))).toMatchObject({ state: "unchanged" });

  // Beyond the offer (sent mail on an inbox-only offer): nothing changes, only the difference is asked; the rule keeps running.
  const beyond = await ok(change({ include_sent: true }));
  expect(beyond).toMatchObject({ state: "requested", exceeded: ["read_scope"] });
  expect(await row(digest)).toMatchObject({ proposal_id: v2.proposal_id, status: "active" });
  expect((await row(digest)).runtime_binding.sent_from).toBeUndefined();
  const card = (await db.pool.query(`SELECT owner_user_id,visibility,payload_json FROM proposals WHERE id=$1`, [beyond.request_id])).rows[0];
  expect(card).toMatchObject({ owner_user_id: reader, visibility: "private" });
  expect(card.payload_json.operation).toEqual({ kind: "gmail_application_update.change", digest_id: digest, expected_version: v2.proposal_id, effects: ["deadline", "interview"], include_sent: true });

  // A second ask beyond, then a change within lands first: the first approval is stale and applies nothing.
  const stale = await ok(change({ include_sent: true, effects: ["deadline"] }));
  expect(stale.state).toBe("requested");
  await ok(change({ effects: ["interview"] }));
  const v3 = (await row(digest)).proposal_id;
  as(reader);
  const staleAccept = await accept(stale.request_id);
  expect(staleAccept.statusCode).toBe(409);
  expect(staleAccept.json().error.metadata.code).toBe("gmail_digest_changed");
  expect(await row(digest)).toMatchObject({ proposal_id: v3, effects: ["interview"] });

  // Asked again at the current version and approved: applied once, as the editor, on that approval (its own basis).
  as(peer);
  const fresh = await ok(change({ include_sent: true }));
  as(reader);
  expect((await accept(fresh.request_id)).statusCode).toBeLessThan(300);
  const approved = await row(digest);
  expect(approved.proposal_id).toBe(fresh.request_id);
  expect(typeof approved.runtime_binding.sent_from).toBe("string");
  const uses = (await db.pool.query(`SELECT status,request_proposal_id,end_reason FROM project_resource_grant_uses WHERE subject_id=$1 ORDER BY created_at`, [digest])).rows;
  expect(uses.filter((u: { status: string }) => u.status === "active")).toEqual([{ status: "active", request_proposal_id: fresh.request_id, end_reason: null }]);
  expect(uses.some((u: { end_reason: string | null }) => u.end_reason === "rule_changed")).toBe(true);
  // A retried approval finds its own use and applies nothing again.
  const { continueApprovedRequest } = await import("../src/modules/projectResources/requestAppliers.js");
  const payload = (await db.pool.query(`SELECT payload_json FROM proposals WHERE id=$1`, [fresh.request_id])).rows[0].payload_json;
  expect(await withTransaction(db.pool, (tx) => continueApprovedRequest(tx, config, fresh.request_id, space, reader, payload, projectResourceRequestCommands))).toEqual({ digest_id: digest, project_id: project });
  expect((await row(digest)).updated_at).toEqual(approved.updated_at);
  const { projectRuleBasis } = await import("../src/modules/sources/gmail/gmailProjectRules.js");
  expect(await projectRuleBasis(db.pool, await row(digest))).toEqual({ ok: true });
});

it("ADR 0040 acceptance: two mailboxes offered across two Projects — rules set up from the page and from an Agent turn scan their own mailbox, read in isolation and write PhD Application facts with mail evidence; the same message on both mailboxes is processed independently; another rule's retry is idempotent; an unknown or unchosen mailbox is refused; concurrent set-ups never exceed an offer", async () => {
  // People: the Space owner (mailbox A, editor of both Projects), a peer (editor of P1 only) and a viewer of P1 (mailbox B).
  const viewer = randomUUID(), p2 = randomUUID();
  await seedSpaceMember(db.pool, { space, user: viewer });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, viewer]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Second','active',now(),now())`, [p2, space, owner]);
  await withTransaction(db.pool, (tx) => pluginServiceFor(config).enablePlugin(tx, "phd_application", space, viewer, {}));
  as(owner);
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: project }));
  await ok(action("official_plugin.project_binding.bind", { plugin_id: "phd_application", project_id: p2 }));
  google.profileEmail = "a@gmail.example"; google.nextSub = "2001";
  const mailboxA = await connect();
  const ownerSide = await ownerConversation();
  await new PgProjectAgentRepository(db.pool).upsertActive({ spaceId: space, projectId: p2, agentId: ownerSide.agent, userId: owner });
  as(viewer);
  google.profileEmail = "b@gmail.example"; google.nextSub = "2002";
  const mailboxB = await connect();
  const viewerSide = await ownerConversation(ownerSide.hostId, viewer);
  const mainline = await mainlineConversation();

  // Offers: A to both Projects, B to P1 with room for one rule only.
  const offer = async (user: string, projectId: string, connection: string, extra: Record<string, unknown> = {}) => {
    as(user);
    return (await ok(action("project.resource_grant.save", { project_id: projectId, resource_kind: "gmail_mailbox", resource_id: connection, purposes: ["application_update"],
      member_scope: "future", outputs: ["interview", "rejected"], ...extra }))).grant.grant_id as string;
  };
  const aP1 = await offer(owner, project, mailboxA);
  const aP2 = await offer(owner, p2, mailboxA);
  const bP1 = await offer(viewer, project, mailboxB, { max_tasks: 1 });

  // With two mailboxes offered to P1 nothing is chosen for the editor; an unknown or another Project's offer is not found.
  as(peer);
  const ambiguous = await action("source.gmail.application_updates.project_create", { project_id: project });
  expect(ambiguous.statusCode).toBe(409);
  expect(ambiguous.json().error.metadata.code).toBe("project_resource_grant_ambiguous");
  expect((await action("source.gmail.application_updates.project_create", { project_id: project, grant_id: randomUUID() })).statusCode).toBe(404);
  expect((await action("source.gmail.application_updates.project_create", { project_id: project, grant_id: aP2 })).statusCode).toBe(404);
  // The peer is not a member of P2: the hidden 404, nothing set up there.
  expect((await action("source.gmail.application_updates.project_create", { project_id: p2, grant_id: aP2 })).statusCode).toBe(404);

  // Entrance 1, the page (HTTP): the peer sets up P1's rule on mailbox A; the owner sets up P2's rule on the same mailbox.
  const r1 = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, grant_id: aP1, effects: ["interview"] }))).digest_id as string;
  as(owner);
  const r3 = (await ok(action("source.gmail.application_updates.project_create", { project_id: p2, grant_id: aP2, effects: ["interview"] }))).digest_id as string;
  // Entrance 2, an Agent turn: the peer's own turn in P1's mainline sets up the rule on mailbox B. Two set-ups at once on
  // B's one-rule offer: exactly one is created, the other only asked of B's owner.
  const tools = ["source.gmail.application_updates.project_create"];
  const turn = await memberTurn(ownerSide.run, peer, mainline.session, tools);
  await db.pool.query(`UPDATE runs SET visibility='selected_users' WHERE id=$1`, [turn.id]);
  for (const reader of [owner, viewer]) await db.pool.query(`INSERT INTO content_access_grants (id,space_id,resource_type,resource_id,grantee_user_id,granted_by_user_id,access_level,created_at,updated_at)
    VALUES ($1,$2,'run',$3,$4,$5,'full',now(),now())`, [randomUUID(), space, turn.id, reader, peer]);
  as(peer);
  const [viaAgent, viaPage] = await Promise.all([
    toolCall(await loadRunRow(turn.id), "source.gmail.application_updates.project_create", { project_id: project, grant_id: bP1, effects: ["interview"] }) as Promise<OperationToolResponse>,
    action("source.gmail.application_updates.project_create", { project_id: project, grant_id: bP1, effects: ["interview"] }),
  ]);
  expect(viaAgent.httpStatus, JSON.stringify(viaAgent.body)).toBe(200);
  const states = [(viaAgent.body as { data: { state: string } }).data.state, viaPage.json().data?.state ?? viaPage.json().state];
  expect(states.sort()).toEqual(["created", "requested"]);
  const r2 = (await db.pool.query(`SELECT id FROM gmail_digests WHERE gmail_connection_id=$1 AND project_id=$2 AND status='active'`, [mailboxB, project])).rows.map((r: { id: string }) => r.id);
  expect(r2).toHaveLength(1);
  const rB = r2[0]!;

  // Each rule runs as the Project's, in its mailbox owner's private execution conversation, on the Agent the offer names.
  const rule = async (id: string) => (await db.pool.query(`SELECT d.*,s.user_id AS session_user FROM gmail_digests d JOIN sessions s ON s.id=d.session_id WHERE d.id=$1`, [id])).rows[0];
  expect(await rule(r1)).toMatchObject({ ownership: "project", owner_user_id: owner, gmail_connection_id: mailboxA, project_id: project, created_by_user_id: peer, session_user: owner });
  expect(await rule(r3)).toMatchObject({ ownership: "project", owner_user_id: owner, gmail_connection_id: mailboxA, project_id: p2, created_by_user_id: owner });
  expect(await rule(rB)).toMatchObject({ ownership: "project", owner_user_id: viewer, gmail_connection_id: mailboxB, project_id: project, created_by_user_id: peer, session_user: viewer });
  expect((await rule(r1)).session_id).not.toBe((await rule(r3)).session_id);

  // Another operator's rule on the same mailbox and Project (the owner, from the page): independent of the peer's.
  as(owner);
  const r1b = (await ok(action("source.gmail.application_updates.project_create", { project_id: project, grant_id: aP1, effects: ["interview"] }))).digest_id as string;
  expect(r1b).not.toBe(r1);
  // Applications in each Project.
  const appP1 = (await ok(action("plugin.phd_application.application.create", { project_id: project, institution: "ETH Zurich", program: "PhD", checklist: "empty" }))).application_id as string;
  const appP2 = (await ok(action("plugin.phd_application.application.create", { project_id: p2, institution: "EPFL", program: "PhD", checklist: "empty" }))).application_id as string;

  // Real scan: one invitation arrives (the synthetic Google serves the same message to both accounts); each mailbox's own
  // sync queues it for its own rules only.
  for (const id of [r1, r1b, r3, rB]) await db.pool.query(`UPDATE gmail_digests SET covered_until=now()-interval '60 seconds' WHERE id=$1`, [id]);
  const invite = deliver({ at: Math.floor(Date.now() / 1000) * 1000 - 30_000 });
  expect(await syncGmailMailbox(config, db.pool, mailboxA)).toMatchObject({ status: "synced" });
  expect(await syncGmailMailbox(config, db.pool, mailboxB)).toMatchObject({ status: "synced" });
  for (const id of [r1, r1b, r3, rB]) expect((await items(id)).map((row) => [row.google_message_id, row.status])).toEqual([[invite.id, "pending"]]);

  // Isolated read and write, rule by rule.
  const runRule = async (digestId: string, _sourceRun: string, hostId: string) => {
    // The run is launched on the configuration the rule's offer froze (the Agent its mailbox owner chose for it).
    const agentId = (await rule(digestId)).agent_id;
    const sourceRun = agentId === ownerSide.agent ? ownerSide.run : viewerSide.run;
    expect(await startGmailDigestDelivery(db.pool, config, digestId)).toBe("started");
    const delivery = await runningDelivery(digestId);
    const launched = await launch(sourceRun, delivery.run_id, hostId);
    const read = await launched.call("source.gmail.digest.read", {});
    expect(read.httpStatus, JSON.stringify(read.body)).toBe(200);
    return { launched, mail: (read.body as { data: { items: { id: string; text: string }[] } }).data.items, runId: delivery.run_id as string };
  };
  const apply = (launched: Awaited<ReturnType<typeof launch>>, projectId: string, applicationId: string, revision: number) =>
    launched.call("plugin.phd_application.mail_fact.apply", { project_id: projectId, application_id: applicationId, expected_revision: revision,
      source: { kind: "gmail", message_id: invite.id, received_at: iso(invite.at) }, effect: { kind: "status", status: "interview" } });
  const appStatus = async (id: string) => (await db.pool.query(`SELECT status,revision FROM plugin_phd_application.applications WHERE id=$1`, [id])).rows[0];

  // P1 on mailbox A: reads only its message, records the fact with the message as its evidence.
  const one = await runRule(r1, ownerSide.run, ownerSide.hostId);
  expect(one.mail.map((m) => m.id)).toEqual([invite.id]);
  const recorded = await apply(one.launched, project, appP1, (await appStatus(appP1)).revision);
  expect(recorded.httpStatus, JSON.stringify(recorded.body)).toBe(200);
  expect((recorded.body as { data: Record<string, unknown> }).data).toMatchObject({ outcome: "recorded", after: "interview", source_message_id: invite.id });
  const afterFirst = await appStatus(appP1);
  expect(afterFirst.status).toBe("interview");
  // It writes only in its own Project: P2's application is not its to touch.
  expect((await apply(one.launched, p2, appP2, (await appStatus(appP2)).revision)).httpStatus).toBe(404);
  expect((await appStatus(appP2)).status).toBe("planning");

  // Another operator's rule on the same mailbox retries the same fact: replayed, nothing written twice.
  const oneB = await runRule(r1b, ownerSide.run, ownerSide.hostId);
  expect(oneB.mail.map((m) => m.id)).toEqual([invite.id]);
  const replay = await apply(oneB.launched, project, appP1, afterFirst.revision);
  expect(replay.httpStatus, JSON.stringify(replay.body)).toBe(200);
  expect((replay.body as { data: Record<string, unknown> }).data).toMatchObject({ outcome: "recorded", replayed: true });
  expect((await appStatus(appP1))).toEqual(afterFirst);

  // P1 on mailbox B — another owner's mailbox, a rule set up through the Agent — reads the same message on its own, in
  // its owner's run; its fact is that mailbox's own evidence and changes the application no further.
  const two = await runRule(rB, viewerSide.run, viewerSide.hostId);
  expect(two.mail.map((m) => m.id)).toEqual([invite.id]);
  expect(two.runId).not.toBe(one.runId);
  expect((await loadRunRow(two.runId))).toMatchObject({ owner_user_id: viewer });
  const fromB = await apply(two.launched, project, appP1, (await appStatus(appP1)).revision);
  expect(fromB.httpStatus, JSON.stringify(fromB.body)).toBe(200);
  expect((await appStatus(appP1)).status).toBe("interview");

  // P2 on mailbox A: the same message again, for its own Project only.
  const three = await runRule(r3, ownerSide.run, ownerSide.hostId);
  expect(three.mail.map((m) => m.id)).toEqual([invite.id]);
  expect((await apply(three.launched, project, appP1, afterFirst.revision)).httpStatus).toBe(404);
  const p2Fact = await apply(three.launched, p2, appP2, (await appStatus(appP2)).revision);
  expect((p2Fact.body as { data: Record<string, unknown> }).data).toMatchObject({ outcome: "recorded", after: "interview", source_message_id: invite.id });
  expect((await appStatus(appP1))).toEqual(afterFirst);

  // Evidence: one fact per Project and mailbox for the message (never one per retry), naming the message, never its text.
  const facts = (await db.pool.query(`SELECT project_id,source_mailbox_id,count(*)::int AS n FROM plugin_phd_application.application_mail_facts
    WHERE source_message_id=$1 GROUP BY project_id,source_mailbox_id ORDER BY project_id,source_mailbox_id`, [invite.id])).rows;
  expect(facts.every((f: { n: number }) => f.n === 1)).toBe(true);
  expect(facts.filter((f: { project_id: string }) => f.project_id === project)).toHaveLength(2);
  expect(facts.filter((f: { project_id: string }) => f.project_id === p2)).toHaveLength(1);
  expect(new Set(facts.filter((f: { project_id: string }) => f.project_id === project).map((f: { source_mailbox_id: string }) => f.source_mailbox_id)).size).toBe(2);
  expect(JSON.stringify(facts)).not.toContain(SUBJECT_MARK);
  const stored = JSON.stringify((await db.pool.query(`SELECT * FROM gmail_digest_mail_items WHERE digest_id=ANY($1::varchar[])`, [[r1, r3, rB]])).rows);
  expect(stored).toContain(invite.id);
  expect(stored).not.toContain(SUBJECT_MARK);
  expect(stored).not.toContain(BODY_MARK);
});
