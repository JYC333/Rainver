import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SourceGoalBindingSpec } from "@rainver/protocol";
import { loadConfig, type ServerConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { agentsModule } from "../src/modules/agents/index.js";
import { createPersonalAssistantSession } from "../src/modules/agents/personalAssistant.js";
import { personalResumeStale } from "../src/modules/agents/personalModelSources.js";
import { SourceGoalConversation } from "../src/modules/sources/goals/conversation.js";
import { proposalsModule } from "../src/modules/proposals/index.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { PgRunToolIdentityRepository } from "../src/modules/runs/runToolIdentityRepository.js";
import { SourceGoalService, type GoalExecutionPort } from "../src/modules/sources/goals/service.js";
import { runSourceGoalTick } from "../src/modules/sources/goals/worker.js";
import { syncChannelCollectionSchedule } from "../src/modules/sources/sourceConnectionScheduler.js";
import { SourceRecipeCreateService } from "../src/modules/sources/sourceRecipes/recipeCreateService.js";
import { SourceRecipeDryRunService } from "../src/modules/sources/sourceRecipes/recipeDryRunService.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { buildRunToolGrants } from "../src/modules/systemActions/runToolGrants.js";
import { conversationToolGrantInput } from "../src/modules/systemActions/scenarioToolAllowance.js";
import { sourcePolicyEnvelope } from "./support/customSourceFixtures.js";
import { seedCustomSourceWorld, upsertCustomSourceSpacePolicy } from "./support/customSourceWorld.js";
import { seedConversationMessages, seedRun, seedServerHost } from "./support/domainSeeds.js";
import { seedTestModelProvider } from "./support/providerTaskFixture.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { runTool } from "./support/runTool.js";
import { seedSourceConnection, setSourceConnectionPolicy } from "./support/sourceConnectionSeed.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { rollBackAndRelease, startInLockOrder } from "./support/lockWait.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { INFORMATION_AGENT_ALERT_DAILY_BUDGET } from "@rainver/protocol";

// The Web personal Assistant's Information Center tools on real PostgreSQL, through the real Run tool authority:
// reads released row by row through the personal model channel (Space egress, the item's own read, Source consent),
// recorded as model context and Agent reads and re-checked after revocation; a one-sentence follow card that is
// accepted by its owner alone, creates the topic through the Source Goal conversation, reuses instead of scheduling
// twice, and runs through its first collection, pause and resume with schedule.*; and topic relations the Assistant
// keeps within a budget, recorded as its own and undoable. Synthetic people, Spaces and Sources only.
const db = useTestDatabase(import.meta.filename);
const READ = "information.center.read", PROPOSE = "information.follow.propose", RELATE = "information.topic_relation.manage", ALERTS = "information.alert.manage";
let OWNER = "", LEAD = "", OUTSIDER = "", HOME = "", TEAM = "", TEAM_PROJECT = "", OUTSIDER_SPACE = "";
let config: ServerConfig, root: string, app: ReturnType<typeof buildModuleServer>;
const channels = new Map<string, string>();
const BUDGET = JSON.stringify({ requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 });

beforeEach(async () => {
  if (!db.available) return;
  channels.clear();
  await resetTables(db.pool, ["source_request_quota_state", "spaces", "users", "machines", "source_provider_connectors", "source_providers", "source_connectors"], { cascade: true });
  OWNER = randomUUID(); LEAD = randomUUID(); OUTSIDER = randomUUID(); HOME = randomUUID(); TEAM = randomUUID(); TEAM_PROJECT = randomUUID(); OUTSIDER_SPACE = randomUUID();
  await seedCustomSourceWorld(db.pool, { spaceId: HOME, userId: OWNER });
  await db.pool.query("UPDATE spaces SET type='personal', created_by_user_id=$2 WHERE id=$1", [HOME, OWNER]);
  await updateSpaceRetrievalSettings(db.pool, HOME, { external_egress_enabled: true });
  root = await mkdtemp(join(tmpdir(), "information-assistant-"));
  config = { ...loadConfig({}), databaseUrl: db.connectionUri, rainverHome: root, artifactStorageRoot: join(root, "artifacts") };
  await upsertCustomSourceSpacePolicy(db.pool, HOME, { default_capture_policy: "reference_only", default_retention_policy: "metadata_only" });
  for (const [user, name] of [[LEAD, "Lead"], [OUTSIDER, "Outsider"]]) {
    await db.pool.query(`INSERT INTO users (id,display_name,status,email,registration_source,created_at,updated_at) VALUES ($1,$2,'active',$3,'system',now(),now())`, [user, name, `${user}@test.invalid`]);
  }
  for (const [space, owner, type] of [[TEAM, LEAD, "team"], [OUTSIDER_SPACE, OUTSIDER, "personal"]]) {
    await db.pool.query(`INSERT INTO spaces (id,name,type,created_by_user_id,created_at,updated_at) VALUES ($1,$1,$2,$3,now(),now())`, [space, type, owner]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())`, [randomUUID(), space, owner]);
  }
  await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: true });
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), TEAM, OWNER]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Study','active',now(),now())`, [TEAM_PROJECT, TEAM, LEAD]);
  for (const [user, role] of [[LEAD, "owner"], [OWNER, "member"]]) {
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, user, role]);
  }
  app = buildModuleServer(config, [systemActionsModule, proposalsModule]);
});
afterEach(async () => { __setAuthIdentityForTests(null); await app?.close(); });
afterAll(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function goal(space: string, owner: string, intent: string, projectId: string | null = null): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,'running',now())`,
    [id, space, owner, projectId, randomUUID(), randomUUID(), JSON.stringify({ intent, includes: [], excludes: [] }), BUDGET]);
  return id;
}
async function source(space: string, owner: string, name: string, input: { readers?: string[]; egress?: "internal_only"; project?: string } = {}) {
  const id = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, readers: input.readers, egress: input.egress, name });
  await db.pool.query(`UPDATE source_connections SET visibility='space_shared', project_id=$2 WHERE id=$1`, [id, input.project ?? null]);
  const channel = randomUUID();
  await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'feed','active','daily',now(),now())`, [channel, space, id, owner, `${name} channel`]);
  channels.set(id, channel);
  return id;
}
async function item(space: string, owner: string, connection: string, goalId: string, input: { url: string; title: string; reason?: string; visibility?: "private" | "space_shared" }) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'full',$5,'feed_entry',$6,$7,$7,'h0','paper.test',now(),now(),now(),'excerpt_saved','summary_only','Private excerpt text','{}'::jsonb,now(),now())`,
    [id, space, owner, input.visibility ?? "private", connection, input.title, input.url]);
  await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
    [randomUUID(), space, goalId, connection, JSON.stringify({ source_connection_id: connection, source_channel_id: channels.get(connection) })]);
  const binding = (await db.pool.query(`SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2`, [goalId, connection])).rows[0].id;
  await db.pool.query(
    `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,selection_reason,delivery_kind,associated_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v','r','r','important',$7,'new_publication',now(),now())`,
    [randomUUID(), space, goalId, id, connection, binding, input.reason ?? null]);
  return id;
}

/** An item a Channel collected (no `source_goal_items`): a member of its Channel topic through the shared relation. */
async function channelItem(space: string, owner: string, connection: string, input: { url: string; title: string }) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,'private','full',$4,'feed_entry',$5,$6,$6,'h0','paper.test',now(),now(),now(),'excerpt_saved','summary_only','Private channel excerpt','{}'::jsonb,now(),now())`,
    [id, space, owner, connection, input.title, input.url]);
  await db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now(),now())`,
    [randomUUID(), space, channels.get(connection), id]);
  return id;
}

interface Turn { id: string; session: string; call(action: string, args: object, key?: string): Promise<{ statusCode: number; json(): any }> }
/** A live turn: the person's own message, the Run bound to its launch, and its Run tool token. */
async function turn(input: { space: string; user: string; assistant?: boolean; text?: string }): Promise<Turn> {
  const id = randomUUID(), agent = randomUUID(), message = randomUUID();
  await seedRun(db.pool, { id, space: input.space, owner: input.user, agent, version: randomUUID() });
  let session: string;
  if (input.assistant) {
    await db.pool.query("UPDATE agents SET agent_kind='standard' WHERE space_id=$1 AND agent_kind='system_assistant' AND project_id IS NULL", [input.space]);
    await db.pool.query("UPDATE agents SET agent_kind='system_assistant',project_id=NULL WHERE id=$1", [agent]);
    session = (await createPersonalAssistantSession(db.pool, input.space, input.user)).id;
  } else {
    session = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,agent_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,NULL,'active',now(),now())`, [session, input.space, input.user, agent]);
  }
  await seedConversationMessages(db.pool, { space: input.space, session, messages: [{ id: message, role: "user", userId: input.user, runId: id, content: input.text ?? "What did my topics find?" }] });
  const { capabilities_json, scenario_tool_allowance } = conversationToolGrantInput({ project_id: null, direct_chat: true, personalAssistant: !!input.assistant });
  const grants = await buildRunToolGrants(capabilities_json, { allowed_tools: scenario_tool_allowance });
  const override = { chat_turn: { schema_version: "chat_turn.v1", user_message_id: message }, ...(input.assistant ? { wechat_personal_reply: true } : {}) };
  await db.pool.query(
    `UPDATE runs SET status='running', project_id=NULL, session_id=$2, instructed_by_user_id=$3, owner_user_id=$3, visibility='private', trigger_origin='manual',
       parent_run_id=NULL, capabilities_json=$4::jsonb, permission_snapshot_json=$5::jsonb, model_override_json=$6::jsonb WHERE id=$1`,
    [id, session, input.user, JSON.stringify(capabilities_json), JSON.stringify({ tool_grants: grants, scenario_tool_allowance }), JSON.stringify(override)]);
  const launch = randomUUID();
  await db.pool.query(`INSERT INTO run_attempts (id,space_id,run_id,attempt_number,status,launch_id,created_at,updated_at) VALUES ($1,$2,$3,1,'running',$4,now(),now())`, [randomUUID(), input.space, id, launch]);
  const token = await new PgRunToolIdentityRepository(db.pool).issue({ id, space_id: input.space }, 60_000, null, launch);
  return { id, session, call: (action, args, key) => runTool(config, id, token, action, args, key) };
}
const result = async (t: Turn, action: string, args: object, key?: string) => {
  const response = await t.call(action, args, key);
  expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
  const body = response.json();
  return (body.data ?? body.result ?? body) as any;
};
const accept = (proposalId: string) => {
  __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
  return app.inject({ method: "POST", url: `/api/v1/proposals/${proposalId}/accept`, headers: { "idempotency-key": randomUUID() }, payload: {} });
};

describe("Information Center Assistant tools", () => {
  it("releases each item through the personal model channel, records context and reads, and re-checks after revocation", async () => {
    if (!db.available) return;
    const mine = await goal(HOME, OWNER, "Agent memory");
    const team = await goal(TEAM, LEAD, "Multi-agent collaboration", TEAM_PROJECT);
    const open = await source(HOME, OWNER, "arXiv");
    const internal = await source(HOME, OWNER, "Internal feed", { egress: "internal_only" });
    const lab = await source(TEAM, LEAD, "Lab feed", { readers: [OWNER], project: TEAM_PROJECT });
    // Its owner lets only another Agent read it, so far.
    await setSourceConnectionPolicy(db.pool, lab, { spaceId: TEAM, ownerUserId: LEAD, readers: [OWNER], consent: { allowed_agent_ids: [randomUUID()] } });
    const a = await item(HOME, OWNER, open, mine, { url: "https://paper.test/a", title: "Paper A", reason: "Private judgment about A" });
    await item(HOME, OWNER, internal, mine, { url: "https://paper.test/b", title: "Paper B" });
    const c = await item(TEAM, LEAD, lab, team, { url: "https://paper.test/c", title: "Paper C", visibility: "space_shared" });

    // Another conversation (not the person's personal Assistant) is not given the tool at all.
    const other = await turn({ space: HOME, user: OWNER });
    expect(JSON.stringify((await other.call("", {})).json())).not.toContain(READ);

    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    expect(JSON.stringify((await t.call("", {})).json())).toContain(READ);
    // The Team Source's owner has not let this person's Assistant Agent read it: its item stays withheld (said so),
    // then is given once they do.
    const before = await result(t, READ, { show: "all" });
    expect(before.items.map((row: { title: string }) => row.title)).toEqual(["Paper A"]);
    expect(before.withheld).toBe(true);
    expect(JSON.stringify(before)).not.toContain(c);
    const agent = (await db.pool.query<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id=$1", [t.id])).rows[0]!.agent_id;
    await setSourceConnectionPolicy(db.pool, lab, { spaceId: TEAM, ownerUserId: LEAD, readers: [OWNER], consent: { allowed_agent_ids: [agent] } });
    const all = await result(t, READ, { show: "all" });
    expect(all).toMatchObject({ ok: true, show: "all", withheld: true });
    expect(all.items.map((row: { title: string }) => row.title).sort()).toEqual(["Paper A", "Paper C"]);
    const serialized = JSON.stringify(all);
    // Summary level only: no judgment text, excerpt or Source credential, and never the browser aggregate's fields.
    expect(serialized).not.toContain("Private judgment");
    expect(serialized).not.toContain("Private excerpt");
    expect(serialized).not.toContain("provenance");
    expect(all.items.find((row: { title: string }) => row.title === "Paper A")).toMatchObject({ reason: "important", copies: [{ space_id: HOME, goal_id: mine, source_item_id: a }] });
    // The Agent's reads and the Session's model context: each Space whose rows were given, with Team authority pinned.
    const reads = (await db.pool.query<{ space_id: string; resource_type: string; resource_ids_json: string[] }>(
      "SELECT space_id,resource_type,resource_ids_json FROM agent_data_read_logs WHERE run_id=$1 AND action_id=$2 ORDER BY space_id", [t.id, READ])).rows;
    expect(reads).toEqual(expect.arrayContaining([
      expect.objectContaining({ space_id: HOME, resource_type: "source_item", resource_ids_json: [a] }),
      expect.objectContaining({ space_id: TEAM, resource_type: "source_item", resource_ids_json: [c] }),
    ]));
    const context = (await db.pool.query<{ metadata_json: Record<string, unknown> }>("SELECT metadata_json FROM sessions WHERE id=$1", [t.session])).rows[0]!.metadata_json;
    expect(context.personal_model_context_sources).toEqual(expect.arrayContaining([HOME, TEAM]));
    expect(context.personal_model_context_authority).toHaveProperty(TEAM);

    const follows = await result(t, READ, { show: "follows" });
    expect(follows.follows.map((row: { goal_id: string }) => row.goal_id).sort()).toEqual([mine, team].sort());
    expect(follows.follows.find((row: { goal_id: string }) => row.goal_id === team)).toMatchObject({ space_id: TEAM, scope: "project", managed_by_you: false });

    // The Team Space's model switch off: its rows are withheld (said so), the personal row still given.
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: false });
    const closed = await result(t, READ, { show: "all" });
    expect(closed.items.map((row: { title: string }) => row.title)).toEqual(["Paper A"]);
    expect(closed.withheld).toBe(true);
    // Back on, then the person loses the Project: the Team item is gone, re-checked at read time.
    await updateSpaceRetrievalSettings(db.pool, TEAM, { external_egress_enabled: true });
    // A new conversation whose model received the Team row: its vendor session may be resumed until the Project is
    // lost, then it is not (the retained context is rechecked, not trusted). (A follows read records its Spaces without
    // Source dependencies, so a conversation that read follows is never resumed: it always starts a fresh context.)
    const fresh = await turn({ space: HOME, user: OWNER, assistant: true });
    const freshAgent = (await db.pool.query<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id=$1", [fresh.id])).rows[0]!.agent_id;
    await setSourceConnectionPolicy(db.pool, lab, { spaceId: TEAM, ownerUserId: LEAD, readers: [OWNER], consent: { allowed_agent_ids: [freshAgent] } });
    expect((await result(fresh, READ, { show: "all" })).items.map((row: { title: string }) => row.title).sort()).toEqual(["Paper A", "Paper C"]);
    const run = (await db.pool.query("SELECT * FROM runs WHERE id=$1", [fresh.id])).rows[0];
    expect(await personalResumeStale(db.pool, run, { lock: false, config })).toBe(false);
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [TEAM_PROJECT, OWNER]);
    expect(await personalResumeStale(db.pool, run, { lock: false, config })).toBe(true);
    const revoked = await result(fresh, READ, { show: "all" });
    expect(revoked.items.map((row: { title: string }) => row.title)).toEqual(["Paper A"]);
    expect(JSON.stringify(revoked)).not.toContain(c);
  });

  it("reads Channel topic items alone and merged with a planned copy, and gives a Channel-label title only as its Source releases it", async () => {
    if (!db.available) return;
    // The planned copy is the Team Project's (another owner's item of the same address); the Channel is the person's.
    const planned = await goal(TEAM, LEAD, "Agent memory", TEAM_PROJECT);
    const open = await source(TEAM, LEAD, "Lab feed", { readers: [OWNER], project: TEAM_PROJECT });
    const feed = await source(HOME, OWNER, "Secret Feed");
    const topic = (await syncChannelCollectionSchedule(db.pool, channels.get(feed)!))!;
    expect(topic).toBeTruthy();
    const only = await channelItem(HOME, OWNER, feed, { url: "https://paper.test/channel-only", title: "Channel only" });
    const plannedCopy = await item(TEAM, LEAD, open, planned, { url: "https://paper.test/shared", title: "Shared paper", visibility: "space_shared" });
    const channelCopy = await channelItem(HOME, OWNER, feed, { url: "https://paper.test/shared", title: "Shared paper" });

    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    const agent = (await db.pool.query<{ agent_id: string }>("SELECT agent_id FROM runs WHERE id=$1", [t.id])).rows[0]!.agent_id;
    const titles = (body: { items: Array<{ title: string }> }) => body.items.map(row => row.title).sort();
    // Readable: a Channel-only item and the merged one (its recommended planned copy and its Channel copy) are both given.
    const all = await result(t, READ, { show: "all" });
    expect(all.withheld).toBe(false);
    expect(titles(all)).toEqual(["Channel only", "Shared paper"]);
    expect(all.items.find((row: { title: string }) => row.title === "Channel only").copies).toEqual([expect.objectContaining({ goal_id: topic, source_item_id: only })]);
    expect(all.items.find((row: { title: string }) => row.title === "Shared paper").copies.map((copy: { source_item_id: string }) => copy.source_item_id).sort())
      .toEqual([plannedCopy, channelCopy].sort());
    expect((await result(t, READ, { show: "recommended" })).items.map((row: { title: string }) => row.title)).toEqual(["Shared paper"]);
    const readIds = async (type: string) => (await db.pool.query<{ resource_ids_json: string[] }>(
      "SELECT resource_ids_json FROM agent_data_read_logs WHERE run_id=$1 AND action_id=$2 AND resource_type=$3", [t.id, READ, type])).rows.flatMap(row => row.resource_ids_json);
    expect(await readIds("source_item")).toEqual(expect.arrayContaining([only, plannedCopy, channelCopy]));
    // The Channel topic's title is its Source's and Monitor's names: given while that Source releases to this model.
    const follows = await result(t, READ, { show: "follows" });
    expect(follows.follows.find((row: { goal_id: string }) => row.goal_id === topic).title).toBe("Secret Feed — Secret Feed channel");
    // Recorded as read: the label's Source (and any topic Source this read named, each released the same way).
    expect(await readIds("source_connection")).toContain(feed);

    const withheldNow = async () => {
      const items = await result(t, READ, { show: "all" });
      expect(items.withheld).toBe(true);
      // One copy withheld withholds the whole merged item; neither the Channel's item ids nor its names are given.
      expect(items.items).toEqual([]);
      const listed = await result(t, READ, { show: "follows" });
      const row = listed.follows.find((entry: { goal_id: string }) => entry.goal_id === topic);
      expect(row).toMatchObject({ title: null });
      expect(JSON.stringify(listed)).not.toContain("Secret Feed");
      expect(listed.next_step).toMatch(/no title/);
      expect(JSON.stringify(items)).not.toContain(only);
      expect(JSON.stringify(items)).not.toContain(channelCopy);
    };
    const feedReads = async () => (await readIds("source_connection")).filter(id => id === feed).length;
    const before = { items: (await readIds("source_item")).length, connections: await feedReads() };
    // The Source's owner lets only another Agent read it: withheld.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: HOME, ownerUserId: OWNER, consent: { allowed_agent_ids: [randomUUID()] } });
    await withheldNow();
    // Every Agent again, but no external model use: still withheld.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: HOME, ownerUserId: OWNER, egress: "internal_only" });
    await withheldNow();
    // Nothing withheld was recorded as read.
    expect((await readIds("source_item")).length).toBe(before.items);
    expect(await feedReads()).toBe(before.connections);
    // Consent back for this Agent: given again.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: HOME, ownerUserId: OWNER, consent: { allowed_agent_ids: [agent] } });
    expect(titles(await result(t, READ, { show: "all" }))).toEqual(["Channel only", "Shared paper"]);
  });

  it("collects the Sources a follows read names as its context's dependencies (never unverifiable) and withholds them once revoked", async () => {
    if (!db.available) return;
    const feed = await source(HOME, OWNER, "Secret Feed");
    const topic = (await syncChannelCollectionSchedule(db.pool, channels.get(feed)!))!;
    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    const session = (await db.pool.query<{ session_id: string }>("SELECT session_id FROM runs WHERE id=$1", [t.id])).rows[0]!.session_id;
    const dependencies = async () => (await db.pool.query<{ m: Record<string, any> }>("SELECT metadata_json AS m FROM sessions WHERE id=$1", [session]))
      .rows[0]!.m.personal_model_context_source_dependencies?.[HOME];
    // The first read of this conversation is the follows list: its Channel label names the Source, released and
    // collected under the same lock, so the retained context rests on that Source rather than on nothing it can verify.
    const listed = await result(t, READ, { show: "follows" });
    expect(listed.follows.find((row: { goal_id: string }) => row.goal_id === topic).title).toBe("Secret Feed — Secret Feed channel");
    const held = await dependencies();
    expect(held).toBeTruthy();
    expect(held).not.toEqual({ unverifiable: true });
    expect(JSON.stringify(held)).toContain(feed);
    // A second read in the same conversation keeps it verifiable.
    await result(t, READ, { show: "follows" });
    expect(await dependencies()).not.toEqual({ unverifiable: true });
    // Revoked for model use: the next read no longer names it.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: HOME, ownerUserId: OWNER, egress: "internal_only" });
    const after = await result(t, READ, { show: "follows" });
    expect(after.follows.find((row: { goal_id: string }) => row.goal_id === topic)).toMatchObject({ title: null });
    expect(JSON.stringify(after)).not.toContain("Secret Feed");
  });

  it("starts following from one sentence on the owner's card, reuses instead of scheduling twice, and runs it through first collection, pause and resume", async () => {
    if (!db.available) return;
    const t = await turn({ space: HOME, user: OWNER, assistant: true, text: "Keep following robotics research releases for me." });
    // The person's own collection Agent (the managed Assistant never plans a topic).
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    const drafted = await result(t, PROPOSE, { request: "Robotics research releases", interval_hours: 2 });
    expect(drafted).toMatchObject({ ok: true, mode: "create", status: "pending" });
    // Asking again in this conversation shows the same card; nothing is followed before acceptance.
    expect((await result(t, PROPOSE, { request: "robotics  research releases", interval_hours: 2 })).proposal_id).toBe(drafted.proposal_id);
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(0);
    const card = (await db.pool.query("SELECT visibility,owner_user_id,summary,payload_json FROM proposals WHERE id=$1", [drafted.proposal_id])).rows[0];
    expect(card).toMatchObject({ visibility: "private", owner_user_id: OWNER, summary: expect.stringMatching(/Nothing happens until you accept/) });
    // The executor is chosen now and shown: the person's own Agent, never the managed Assistant.
    expect(card.payload_json.executor).toMatchObject({ agent_id: "goal-agent", profile_name: "Default" });
    expect(card.summary).toMatch(/Run by your Agent/);

    // Someone else cannot accept it.
    __setAuthIdentityForTests({ spaceId: HOME, userId: LEAD });
    expect((await app.inject({ method: "POST", url: `/api/v1/proposals/${drafted.proposal_id}/accept`, headers: { "idempotency-key": randomUUID() }, payload: {} })).statusCode).not.toBe(200);
    const accepted = await accept(drafted.proposal_id);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().data).toMatchObject({ result_type: "information_follow", result: { mode: "created", space_id: HOME } });
    const goalId = accepted.json().data.result.goal_id as string;
    const created = (await db.pool.query("SELECT owner_user_id,space_id,project_id,follow_json,creation_key FROM source_goals WHERE id=$1", [goalId])).rows[0];
    expect(created).toMatchObject({ owner_user_id: OWNER, space_id: HOME, project_id: null, creation_key: `information-follow:${drafted.proposal_id}`, follow_json: { interval_seconds: 7200 } });
    const planning = (await db.pool.query<{ id: string; status: string }>(
      "SELECT id,status FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=$1 AND contract_snapshot_json->'workflow_input_json'->'source_goal'->>'purpose'='explore'", [goalId])).rows;
    expect(planning).toEqual([expect.objectContaining({ status: "queued" })]);
    // The same request again: the person already follows it, so nothing is drafted or scheduled twice.
    const again = await result(t, PROPOSE, { request: "Robotics research releases" });
    expect(again).toMatchObject({ ok: false, error: "information_follow_already_following" });

    // The planning Run writes the first plan: the confirmed follow activates it, and its first collection is due.
    const identity = { spaceId: HOME, userId: OWNER };
    await db.pool.query(`UPDATE runs r SET status='running',runtime_profile_id=p.id,runtime_key=p.runtime_key,runtime_profile_snapshot_json=to_jsonb(p)
      FROM agent_runtime_profiles p WHERE r.id=$1 AND p.id=r.requested_runtime_profile_id`, [planning[0]!.id]);
    const specs: SourceGoalBindingSpec[] = [];
    const creator = new SourceRecipeCreateService(db.pool, config), dry = new SourceRecipeDryRunService(db.pool, config);
    const made = await creator.createSource(identity, { name: "feed", endpoint_url: "https://fixture.test/feed", fetch_frequency: "manual", source_type: "rss", capture_policy: "reference_only", retention_policy: "metadata_only" });
    await dry.dryRunRecipeVersion(identity, made.connection.id, { recipe_version_id: made.recipe_version.id,
      fixture_content: "<rss><channel><item><title>Robotics feed</title><guid>feed</guid><link>https://fixture.test/feed</link><pubDate>Mon, 26 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>" });
    await creator.activateRecipe(identity, made.connection.id, { recipe_version_id: made.recipe_version.id });
    specs.push({ source_connection_id: made.connection.id, source_channel_id: made.connection.source_channel_id, reason: "feed", supports_history: true, implementation: { kind: "connector" } });
    const executor: GoalExecutionPort = { async execute(_identity, _goal, spec, cursor) {
      return { output: { contract_version: "custom_source.handler_output.v1", items: [{ external_id: "r1", title: "Robotics release", source_uri: "https://fixture.test/r1", published_at: "2026-10-26T00:00:00Z", snapshots: [], evidence: [] }] },
        fixture: { responses: [] }, source_kind: spec.reason, cursor: { ...cursor, watermark: "2026-10-26T00:00:00Z" }, filesRoot: root,
        envelope: sourcePolicyEnvelope({ allowed_network_origins: ["https://fixture.test"], retention_policy: "metadata_only", capture_policy: "reference_only" }), cleanup: async () => {} };
    } };
    const service = new SourceGoalService(db.pool, config, executor);
    const revision = (await db.pool.query<{ revision: number }>("SELECT revision FROM source_goals WHERE id=$1", [goalId])).rows[0]!.revision;
    await service.writeVersion(identity, { goal_id: goalId, expected_revision: revision, plan: { title: "Robotics", summary: "Research releases", sources: specs, limitations: [] } }, planning[0]!.id);
    const task = async () => (await db.pool.query("SELECT g.status,t.status AS task_status FROM source_goals g JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id WHERE g.id=$1", [goalId])).rows;
    expect(await task()).toEqual([{ status: "running", task_status: "active" }]);
    await runSourceGoalTick(db.pool, config, goalId, HOME, executor);
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goal_items WHERE goal_id=$1", [goalId])).rows[0].n).toBeGreaterThan(0);
    const followed = (await result(t, READ, { show: "follows" })).follows.find((row: { goal_id: string }) => row.goal_id === goalId);
    expect(followed).toMatchObject({ status: "running", managed_by_you: true, interval_seconds: 7200 });
    expect(followed.items_total).toBeGreaterThan(0);

    // Later checks are the topic's own schedule, paused and resumed with the existing schedule tools.
    expect(await result(t, "schedule.set_status", { category: "source_goal", id: goalId, status: "paused" })).toMatchObject({ status: "paused" });
    expect(await task()).toEqual([{ status: "paused", task_status: "paused" }]);
    // Asked again while paused, every 3 hours: the card reuses that topic (one schedule), says the frequency it does not
    // apply, and accepting neither resumes it nor changes how often it runs.
    const reuse = await result(t, PROPOSE, { request: "Robotics research releases", interval_hours: 3 });
    expect(reuse).toMatchObject({ ok: true, mode: "reuse" });
    expect(reuse.next_step).toMatch(/schedule\.update/);
    const reuseCard = (await db.pool.query("SELECT summary,payload_json FROM proposals WHERE id=$1", [reuse.proposal_id])).rows[0];
    expect(reuseCard.payload_json).toMatchObject({ current_interval_seconds: 7200, requested_interval_seconds: 10800, executor: { agent_id: "goal-agent" } });
    expect(reuseCard.summary).toMatch(/does not change the frequency \(it stays every 2 hours\)/);
    const reused = await accept(reuse.proposal_id);
    expect(reused.statusCode, reused.body).toBe(200);
    expect(reused.json().data.result).toMatchObject({ mode: "already_following", goal_id: goalId, frequency_unchanged: true, paused: true });
    expect((await db.pool.query("SELECT follow_json->>'interval_seconds' AS i FROM source_goals WHERE id=$1", [goalId])).rows[0].i).toBe("7200");
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(1);
    expect((await db.pool.query("SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick'")).rows[0].n).toBe(1);
    expect(await task()).toEqual([{ status: "paused", task_status: "paused" }]);
    const sourceAudits = async () => (await db.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM policy_decision_records WHERE action='source.connection.manage' AND resource_id=$1 AND actor_id=$2 AND decision='allow' AND metadata_json->>'operation_outcome' IS NULL",
      [made.connection.id, OWNER],
    )).rows[0]!.n;
    const beforeResume = await sourceAudits();
    expect(await result(t, "schedule.set_status", { category: "source_goal", id: goalId, status: "active" })).toMatchObject({ status: "active" });
    expect(await task()).toEqual([{ status: "running", task_status: "active" }]);
    expect(await sourceAudits()).toBe(beforeResume + 1);
    // The frequency changes through the existing schedule tool, not a card (a slower rule needs no new confirmation;
    // the approved limit stays).
    const updated = await result(t, "schedule.update", { category: "source_goal", id: goalId, schedule: { kind: "interval", every_minutes: 180 } });
    expect(updated).toMatchObject({ ok: true, category: "source_goal", id: goalId });
    expect(updated.schedule_description).toMatch(/every 3 h/);
    // The resumed topic's next scheduled check runs through the worker again without duplicating what it found.
    const found = (await db.pool.query("SELECT count(*)::int n FROM source_goal_items WHERE goal_id=$1", [goalId])).rows[0].n;
    await runSourceGoalTick(db.pool, config, goalId, HOME, executor);
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goal_items WHERE goal_id=$1", [goalId])).rows[0].n).toBe(found);

    // Adjusting the topic goes to its own conversation and re-plans it; a Project or foreign topic is refused.
    await db.pool.query("UPDATE runs SET status='succeeded' WHERE id=$1", [planning[0]!.id]);
    const adjust = await result(t, PROPOSE, { request: "Only humanoid robots", goal_id: goalId });
    expect(adjust).toMatchObject({ ok: true, mode: "adjust" });
    const adjusted = await accept(adjust.proposal_id);
    expect(adjusted.statusCode, adjusted.body).toBe(200);
    expect(adjusted.json().data.result).toMatchObject({ mode: "adjusted", goal_id: goalId, run_id: expect.any(String) });
    const foreign = await goal(TEAM, LEAD, "Team robots", TEAM_PROJECT);
    expect(await result(t, PROPOSE, { request: "Change it", goal_id: foreign })).toMatchObject({ ok: false, error: "information_follow_not_adjustable" });
  });

  it("binds the card to the person's own Agent when drafted, explains setup when only the managed Assistant exists, and never switches Agent on acceptance", async () => {
    if (!db.available) return;
    const t = await turn({ space: HOME, user: OWNER, assistant: true, text: "Follow quantum sensing news." });
    // Only the managed Assistant: nothing is drafted, and the Agent is told how the person sets one up.
    const none = await result(t, PROPOSE, { request: "Quantum sensing news" });
    expect(none).toMatchObject({ ok: false, error: "information_follow_executor_required", message: expect.stringMatching(/Agents → New Agent/) });
    expect((await db.pool.query("SELECT count(*)::int n FROM proposals WHERE proposal_type='information_follow'")).rows[0].n).toBe(0);

    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    // A long request keeps every condition on the card; only the request itself is shortened in the stored summary.
    const long = `Quantum sensing news ${"with many specific conditions ".repeat(60)}`.slice(0, 1990);
    const drafted = await result(t, PROPOSE, { request: long, interval_hours: 6 });
    expect(drafted).toMatchObject({ ok: true, mode: "create" });
    const row = (await db.pool.query("SELECT summary,payload_json FROM proposals WHERE id=$1", [drafted.proposal_id])).rows[0];
    expect(row.summary.length).toBeLessThanOrEqual(2000);
    for (const part of [/every 6 hours/, /at most 8 searches per check and 20 items per Source/, /Run by your Agent/, /Only you see it/, /Nothing happens until you accept/]) expect(row.summary).toMatch(part);
    expect(row.payload_json.request).toBe(long.trim());
    // The owner's own Proposal read carries the card's details for the localized card; another person reads nothing.
    __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
    const read = await app.inject({ method: "GET", url: `/api/v1/proposals/${drafted.proposal_id}` });
    expect(read.statusCode, read.body).toBe(200);
    expect((read.json().data ?? read.json()).information_follow).toMatchObject({ mode: "create", interval_seconds: 21600, executor: { agent_id: "goal-agent", profile_name: "Default" } });
    // The card's real entry: the Web personal Assistant conversation shows it under the turn, to its owner only.
    const assistantApp = buildModuleServer(config, [agentsModule]);
    try {
      const conversation = await assistantApp.inject({ method: "GET", url: `/api/v1/me/assistant?session_id=${t.session}` });
      expect(conversation.statusCode, conversation.body).toBe(200);
      const cards = (conversation.json().messages as Array<{ action_previews?: Array<Record<string, unknown>> }>).flatMap(message => message.action_previews ?? []);
      expect(cards).toEqual([expect.objectContaining({ proposal_id: drafted.proposal_id, action_id: PROPOSE, status: "proposed", decidable_by_user_id: OWNER })]);
    } finally { await assistantApp.close(); }

    // A newer default Agent appears and the bound Agent is switched off: acceptance refuses instead of
    // choosing the other Agent, and nothing is created.
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "newer-agent", version: "newer-agent-version" });
    await db.pool.query("UPDATE agents SET created_at=now()-interval '1 year' WHERE id='newer-agent'");
    await db.pool.query("UPDATE agents SET status='disabled' WHERE id='goal-agent'");
    const refused = await accept(drafted.proposal_id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain("information_follow_executor_unavailable");
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(0);
    expect((await db.pool.query("SELECT status FROM proposals WHERE id=$1", [drafted.proposal_id])).rows[0].status).toBe("pending");
    // Back on: accepted with the Agent the card showed.
    await db.pool.query("UPDATE agents SET status='active' WHERE id='goal-agent'");
    const ok = await accept(drafted.proposal_id);
    expect(ok.statusCode, ok.body).toBe(200);
    const goalId = ok.json().data.result.goal_id;
    expect((await db.pool.query("SELECT agent_id FROM source_goals WHERE id=$1", [goalId])).rows[0].agent_id).toBe("goal-agent");
  });

  it("serializes acceptances across conversations: equivalent cards start one topic and one first collection, an old card is not replayed into a second, and a similar one is never merged", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    // Three conversations (separate Sessions), each with its own card for the same request, the oldest drafted first.
    const card = async (request: string, interval_hours?: number) =>
      result(await turn({ space: HOME, user: OWNER, assistant: true }), PROPOSE, { request, ...(interval_hours ? { interval_hours } : {}) });
    const oldCard = await card("Battery recycling policy");
    const first = await card("Battery recycling policy");
    const second = await card("battery  recycling policy", 12);
    expect(new Set([oldCard.proposal_id, first.proposal_id, second.proposal_id]).size).toBe(3);
    // Accepted at the same time.
    const [x, y] = await Promise.all([accept(first.proposal_id), accept(second.proposal_id)]);
    expect([x.statusCode, y.statusCode], `${x.body} ${y.body}`).toEqual([200, 200]);
    const modes = [x.json().data.result.mode, y.json().data.result.mode].sort();
    expect(modes).toEqual(["already_following", "created"]);
    const goals = (await db.pool.query<{ id: string }>("SELECT id FROM source_goals")).rows;
    expect(goals).toHaveLength(1);
    expect(new Set([x.json().data.result.goal_id, y.json().data.result.goal_id])).toEqual(new Set([goals[0]!.id]));
    const planning = async () => (await db.pool.query("SELECT count(*)::int n FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'source_goal'->>'goal_id'=$1", [goals[0]!.id])).rows[0].n;
    expect(await planning()).toBe(1);
    // The 12-hour card did not silently change the schedule; it says so.
    const late = [x, y].find(r => r.json().data.result.mode === "already_following")!;
    if (late === y) expect(late.json().data.result).toMatchObject({ frequency_unchanged: true });
    // The old card accepted afterwards: still one topic and one planning Run; accepting it again changes nothing.
    const replay = await accept(oldCard.proposal_id);
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().data.result).toMatchObject({ mode: "already_following", goal_id: goals[0]!.id });
    expect((await accept(oldCard.proposal_id)).statusCode).not.toBe(500);
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(1);
    expect(await planning()).toBe(1);

    // A card for a similar (not equivalent) request drafted before the topic existed is outdated: no fuzzy merge,
    // no second topic.
    await db.pool.query("UPDATE source_goals SET status='deleted' WHERE id=$1", [goals[0]!.id]);
    const similar = await card("Battery recycling policy updates");
    await db.pool.query("UPDATE source_goals SET status='running' WHERE id=$1", [goals[0]!.id]);
    const merged = await accept(similar.proposal_id);
    expect(merged.statusCode).toBe(409);
    expect(merged.body).toContain("information_follow_card_outdated");
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(1);

    // An equivalent topic run by a different Agent is not taken over by a card bound to another one.
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "other-agent", version: "other-agent-version" });
    await db.pool.query("UPDATE source_goals SET status='deleted' WHERE id=$1", [goals[0]!.id]);
    const other = await card("Battery recycling policy");
    await db.pool.query("UPDATE source_goals SET status='running',agent_id='other-agent',runtime_profile_id=(SELECT id FROM agent_runtime_profiles WHERE agent_id='other-agent' AND is_default) WHERE id=$1", [goals[0]!.id]);
    const taken = await accept(other.proposal_id);
    expect(taken.statusCode).toBe(409);
    expect(taken.body).toContain("information_follow_card_outdated");
  });

  it("follows an existing unfollowed topic of the person's with the card's limits instead of creating a second one", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent' AND is_default")).rows[0]!.id;
    const begun = await new SourceGoalConversation(db.pool, config).beginIn(db.pool, { spaceId: HOME, userId: OWNER }, {
      intent: "Ocean carbon capture research", idempotency_key: randomUUID(), agent_id: "goal-agent", runtime_profile_id: profile, search_path: "api",
    });
    expect((await db.pool.query("SELECT follow_json FROM source_goals WHERE id=$1", [begun.goalId])).rows[0].follow_json).toBeNull();
    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    const card = await result(t, PROPOSE, { request: "Ocean carbon capture research", interval_hours: 4 });
    expect(card).toMatchObject({ ok: true, mode: "reuse" });
    const payload = (await db.pool.query("SELECT payload_json FROM proposals WHERE id=$1", [card.proposal_id])).rows[0].payload_json;
    expect(payload).toMatchObject({ goal_id: begun.goalId, interval_seconds: 14400, requested_interval_seconds: null, executor: { agent_id: "goal-agent" } });
    const accepted = await accept(card.proposal_id);
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(accepted.json().data.result).toMatchObject({ mode: "reused", goal_id: begun.goalId });
    expect((await db.pool.query("SELECT follow_json->>'interval_seconds' AS i FROM source_goals WHERE id=$1", [begun.goalId])).rows[0].i).toBe("14400");
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(1);
  });

  it("keeps a paused topic paused without promising a frequency or budget, and never lets a keep-only card start a follow after the topic changes", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent' AND is_default")).rows[0]!.id;
    const topic = async (intent: string) => (await new SourceGoalConversation(db.pool, config).beginIn(db.pool, { spaceId: HOME, userId: OWNER }, {
      intent, idempotency_key: randomUUID(), agent_id: "goal-agent", runtime_profile_id: profile, search_path: "api",
    })).goalId;
    const state = async (id: string) => (await db.pool.query("SELECT status,follow_json FROM source_goals WHERE id=$1", [id])).rows[0];
    const ticks = async (id: string) => (await db.pool.query("SELECT count(*)::int n FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=$1", [id])).rows[0].n;
    const card = async (request: string, interval_hours?: number) =>
      result(await turn({ space: HOME, user: OWNER, assistant: true }), PROPOSE, { request, ...(interval_hours ? { interval_hours } : {}) });
    const proposal = async (id: string) => (await db.pool.query("SELECT title,summary,status,payload_json FROM proposals WHERE id=$1", [id])).rows[0];

    // Paused and not followed: the card only keeps it, says it stays paused and how to resume, and promises no
    // frequency or budget; accepting writes nothing.
    const unfollowed = await topic("Ocean carbon capture research");
    const running = (await state(unfollowed)).status;
    await db.pool.query("UPDATE source_goals SET status='paused' WHERE id=$1", [unfollowed]);
    const keep = await card("Ocean carbon capture research", 4);
    expect(keep).toMatchObject({ ok: true, mode: "reuse" });
    expect(keep.next_step).toMatch(/keeps it paused, starts nothing and sets no frequency or budget/);
    const kept = await proposal(keep.proposal_id);
    expect(kept.payload_json).toMatchObject({ goal_id: unfollowed, goal_status: "paused", current_interval_seconds: null, requested_interval_seconds: 14400 });
    expect(kept.title).toBe("Keep an existing topic");
    expect(kept.summary).toMatch(/paused and not followed: accepting keeps it as it is/);
    expect(kept.summary).toMatch(/nothing is scheduled and no frequency or budget is set; to have it run, resume it on the topic page/);
    expect(kept.summary).not.toMatch(/accepting follows it|at most 8 searches/);
    const keptOut = await accept(keep.proposal_id);
    expect(keptOut.statusCode, keptOut.body).toBe(200);
    expect(keptOut.json().data.result).toMatchObject({ mode: "reused", goal_id: unfollowed, paused: true, activated_version_id: null });
    expect(await state(unfollowed)).toEqual({ status: "paused", follow_json: null });
    expect(await ticks(unfollowed)).toBe(0);

    // The same keep-only card drafted while paused, accepted after the topic was resumed (neither paused nor followed):
    // it is outdated, not a follow; a fresh card then follows it with its own limits.
    const drift = await card("Ocean carbon capture research");
    expect((await proposal(drift.proposal_id)).payload_json).toMatchObject({ goal_status: "paused" });
    await db.pool.query("UPDATE source_goals SET status=$2 WHERE id=$1", [unfollowed, running]);
    const refused = await accept(drift.proposal_id);
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("information_follow_card_outdated");
    expect(await state(unfollowed)).toEqual({ status: running, follow_json: null });
    expect(await ticks(unfollowed)).toBe(0);
    expect((await proposal(drift.proposal_id)).status).toBe("pending");
    const fresh = await card("Ocean carbon capture research", 4);
    expect((await proposal(fresh.proposal_id)).payload_json).toMatchObject({ goal_status: running, requested_interval_seconds: null, interval_seconds: 14400 });
    expect((await proposal(fresh.proposal_id)).title).toBe("Follow a topic");
    const followed = await accept(fresh.proposal_id);
    expect(followed.statusCode, followed.body).toBe(200);
    expect(followed.json().data.result).toMatchObject({ mode: "reused", goal_id: unfollowed });
    expect((await state(unfollowed)).follow_json).toMatchObject({ interval_seconds: 14400 });

    // Followed and paused: the card and its result say it stays paused; accepting neither resumes nor changes it.
    const paused = await topic("Deep sea mining regulation");
    const follow = { interval_seconds: 7200, requests_per_run: 8, items_per_source: 20 };
    await db.pool.query("UPDATE source_goals SET status='paused',follow_json=$2::jsonb WHERE id=$1", [paused, JSON.stringify(follow)]);
    const stay = await card("Deep sea mining regulation");
    expect((await proposal(stay.proposal_id)).payload_json).toMatchObject({ goal_id: paused, goal_status: "paused", current_interval_seconds: 7200 });
    expect((await proposal(stay.proposal_id)).summary).toMatch(/It is paused and stays paused: accepting does not resume it; resume it on the topic page/);
    const stayed = await accept(stay.proposal_id);
    expect(stayed.statusCode, stayed.body).toBe(200);
    expect(stayed.json().data.result).toMatchObject({ mode: "already_following", goal_id: paused, paused: true });
    expect(await state(paused)).toEqual({ status: "paused", follow_json: follow });

    // A keep-only card of a followed topic, accepted after its follow is gone and it is no longer paused: outdated,
    // never a follow with the card's stored interval.
    const old = await card("Deep sea mining regulation");
    await db.pool.query("UPDATE source_goals SET status=$2,follow_json=NULL WHERE id=$1", [paused, running]);
    const stale = await accept(old.proposal_id);
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toContain("information_follow_card_outdated");
    expect(await state(paused)).toEqual({ status: running, follow_json: null });
    expect(await ticks(paused)).toBe(0);
  });

  it("names a similar but distinct topic only as a hint (English and Chinese), lets the person start it separately or use the existing one, reuses an equivalent one beyond any ranking, and never passes off a slower one", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent' AND is_default")).rows[0]!.id;
    const topic = async (intent: string, follow?: number) => {
      const id = (await new SourceGoalConversation(db.pool, config).beginIn(db.pool, { spaceId: HOME, userId: OWNER }, {
        intent, idempotency_key: randomUUID(), agent_id: "goal-agent", runtime_profile_id: profile, search_path: "api",
      })).goalId;
      if (follow) await db.pool.query("UPDATE source_goals SET follow_json=$2::jsonb WHERE id=$1", [id, JSON.stringify({ interval_seconds: follow, requests_per_run: 8, items_per_source: 20 })]);
      return id;
    };
    const card = async (args: object) => result(await turn({ space: HOME, user: OWNER, assistant: true }), PROPOSE, args);
    const proposal = async (id: string) => (await db.pool.query("SELECT summary,payload_json FROM proposals WHERE id=$1", [id])).rows[0];
    const goals = async () => (await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n;

    // Followed "policy", asked for "technology" (Dice ≈ 0.67): not "already following"; a create card that names the
    // similar topic and says accepting adds a separate one.
    const policy = await topic("Battery recycling policy", 86400);
    const tech = await card({ request: "Battery recycling technology" });
    expect(tech).toMatchObject({ ok: true, mode: "create", similar_here_count: 1 });
    expect(tech.next_step).toMatch(/information\.center\.read show follows.*use_goal_id/);
    // The similar topic's title and id stay on the person's own card, never in the model result.
    expect(tech).not.toHaveProperty("similar_here");
    expect(JSON.stringify(tech)).not.toMatch(/Battery recycling policy/);
    expect(JSON.stringify(tech)).not.toContain(policy);
    const techCard = await proposal(tech.proposal_id);
    expect(techCard.payload_json).toMatchObject({ mode: "create", goal_id: null, similar_here: [{ goal_id: policy }] });
    expect(techCard.summary).toMatch(/separate from your similar topic\(s\) here .*accepting adds an independent topic/);
    const separate = await accept(tech.proposal_id);
    expect(separate.statusCode, separate.body).toBe(200);
    expect(separate.json().data.result).toMatchObject({ mode: "created" });
    expect(separate.json().data.result.goal_id).not.toBe(policy);
    expect(await goals()).toBe(2);

    // Chinese: 追踪电池回收政策 (not followed) vs 追踪电池回收技术. The person chooses the existing topic and its results:
    // a reuse card that says so, which follows that topic instead of adding one.
    const zhPolicy = await topic("追踪电池回收政策");
    const zh = await card({ request: "追踪电池回收技术", interval_hours: 6 });
    expect(zh).toMatchObject({ ok: true, mode: "create", similar_here_count: 1 });
    expect(JSON.stringify(zh)).not.toMatch(/追踪电池回收政策/);
    expect((await proposal(zh.proposal_id)).payload_json).toMatchObject({ similar_here: [{ goal_id: zhPolicy, title: "追踪电池回收政策" }] });
    const chosen = await card({ request: "追踪电池回收技术", interval_hours: 6, use_goal_id: zhPolicy });
    expect(chosen).toMatchObject({ ok: true, mode: "reuse" });
    const chosenCard = await proposal(chosen.proposal_id);
    expect(chosenCard.payload_json).toMatchObject({ goal_id: zhPolicy, reuse_basis: "chosen", interval_seconds: 21600 });
    expect(chosenCard.summary).toMatch(/You chose to use .* instead of a separate new topic/);
    const used = await accept(chosen.proposal_id);
    expect(used.statusCode, used.body).toBe(200);
    expect(used.json().data.result).toMatchObject({ mode: "reused", goal_id: zhPolicy });
    expect(await goals()).toBe(3);
    // A Project topic, or one that is not the person's, cannot be chosen.
    expect(await card({ request: "追踪电池回收技术", use_goal_id: await goal(TEAM, LEAD, "Team topic", TEAM_PROJECT) }))
      .toMatchObject({ ok: false, error: "information_follow_not_reusable" });

    // Equivalent requests are found whatever the similarity ranking: five identical topics the person reads elsewhere
    // rank first, yet this Space's equivalent topic is reused.
    for (let i = 0; i < 5; i++) await goal(TEAM, OWNER, "Solid state battery patents");
    const local = await topic("Solid state battery patents");
    const eq = await card({ request: "solid  state battery PATENTS" });
    expect(eq).toMatchObject({ ok: true, mode: "reuse" });
    expect((await proposal(eq.proposal_id)).payload_json).toMatchObject({ goal_id: local, reuse_basis: "equivalent" });

    // An equivalent topic already followed daily: asked again with no frequency or a slower one, it is already followed;
    // asked every 2 hours, its results are not passed off as fresh enough and nothing is drafted or scheduled twice.
    expect(await card({ request: "Battery recycling policy" })).toMatchObject({ ok: false, error: "information_follow_already_following" });
    expect(await card({ request: "Battery recycling policy", interval_hours: 48 })).toMatchObject({ ok: false, error: "information_follow_already_following" });
    const faster = await card({ request: "Battery recycling policy", interval_hours: 2 });
    expect(faster).toMatchObject({ ok: false, error: "information_follow_frequency_differs", message: expect.stringMatching(/schedule\.update/) });
    expect((await db.pool.query("SELECT follow_json->>'interval_seconds' AS i FROM source_goals WHERE id=$1", [policy])).rows[0].i).toBe("86400");
    expect(await goals()).toBe(10);
  });

  it("judges the whole similar set, not only the 20 a card shows: 21 similar topics are re-placed, a 22nd that appears refuses, and a new card drafted against all 22 is accepted", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent' AND is_default")).rows[0]!.id;
    const topic = async (intent: string) => (await new SourceGoalConversation(db.pool, config).beginIn(db.pool, { spaceId: HOME, userId: OWNER }, {
      intent, idempotency_key: randomUUID(), agent_id: "goal-agent", runtime_profile_id: profile, search_path: "api",
    })).goalId;
    const proposal = async (id: string) => (await db.pool.query("SELECT status,summary,payload_json FROM proposals WHERE id=$1", [id])).rows[0];
    const goals = async () => (await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n;
    for (let i = 1; i <= 21; i++) await topic(`Grid battery storage tenders v${String(i).padStart(2, "0")}`);

    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    const request = { request: "Grid battery storage tenders" };
    const drafted = await result(t, PROPOSE, request, "follow-call-1");
    expect(drafted).toMatchObject({ ok: true, mode: "create", similar_here_count: 21 });
    expect(drafted).not.toHaveProperty("similar_here");
    expect(JSON.stringify(drafted)).not.toMatch(/tenders v\d/);
    const card = await proposal(drafted.proposal_id);
    expect(card.payload_json.similar_here).toHaveLength(20);
    expect(card.payload_json).toMatchObject({ similar_here_count: 21, similar_here_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(card.summary).toMatch(/and 18 more/);
    // Shown 20, digest server-only: not on the owner's card read, not in the model result.
    __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
    const read = await app.inject({ method: "GET", url: `/api/v1/proposals/${drafted.proposal_id}` });
    expect(read.statusCode, read.body).toBe(200);
    const shown = (read.json().data ?? read.json()).information_follow;
    expect(shown.similar_here).toHaveLength(20);
    expect(shown).not.toHaveProperty("similar_here_digest");
    expect(read.body).not.toContain(card.payload_json.similar_here_digest);
    expect(JSON.stringify(drafted)).not.toContain(card.payload_json.similar_here_digest);
    // The idempotent replay and asking again re-place the same card, and carry no titles either.
    const replay = await result(t, PROPOSE, request, "follow-call-1");
    expect(replay).toEqual(drafted);
    const again = await result(t, PROPOSE, request);
    expect(again.proposal_id).toBe(drafted.proposal_id);
    expect(JSON.stringify(again)).not.toMatch(/tenders v\d/);

    // A 22nd similar topic appears after drafting: the card no longer names the set the person weighed.
    await topic("Grid battery storage tenders v22");
    const refused = await accept(drafted.proposal_id);
    expect(refused.statusCode).toBe(409);
    expect(refused.body).toContain("information_follow_card_outdated");
    expect((await proposal(drafted.proposal_id)).status).toBe("pending");
    expect(await goals()).toBe(22);
    // Asking again drafts a new card against all 22, and accepting it adds the separate topic.
    const redrafted = await result(t, PROPOSE, request);
    expect(redrafted.proposal_id).not.toBe(drafted.proposal_id);
    expect(redrafted).toMatchObject({ ok: true, mode: "create", similar_here_count: 22 });
    const ok = await accept(redrafted.proposal_id);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data.result).toMatchObject({ mode: "created" });
    expect(await goals()).toBe(23);
  });

  it("binds the card to its executor's runtime configuration: a changed model under the same Profile id refuses, and a new card is drafted and runs", async () => {
    if (!db.available) return;
    await seedRun(db.pool, { id: randomUUID(), space: HOME, owner: OWNER, agent: "goal-agent", version: "goal-agent-version" });
    // A model-provider Profile on the server host, whose model the card shows.
    const host = randomUUID(), provider = await seedTestModelProvider(db.pool, { space: HOME, owner: OWNER, config });
    await seedServerHost(db.pool, { id: host });
    await db.pool.query(`UPDATE agent_runtime_profiles SET backend_mode='model_provider',model_provider_id=$1,model_name='model-a',execution_host_id=$2,
      runtime_installation='managed:1.0.0',workspace_mode='managed',workspace_location_id=NULL WHERE agent_id='goal-agent'`, [provider, host]);
    const t = await turn({ space: HOME, user: OWNER, assistant: true });
    const drafted = await result(t, PROPOSE, { request: "Grid storage tenders" });
    expect(drafted).toMatchObject({ ok: true, mode: "create" });
    const payload = (await db.pool.query("SELECT payload_json FROM proposals WHERE id=$1", [drafted.proposal_id])).rows[0].payload_json;
    expect(payload).toMatchObject({ executor: { agent_id: "goal-agent", model_name: "model-a" }, executor_binding: expect.stringMatching(/^[a-f0-9]{64}$/) });
    // The digest stays on the server: not in the model's result, not on the owner's card read.
    expect(JSON.stringify(drafted)).not.toContain(payload.executor_binding);
    __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
    const read = await app.inject({ method: "GET", url: `/api/v1/proposals/${drafted.proposal_id}` });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.body).not.toContain(payload.executor_binding);
    expect((read.json().data ?? read.json()).information_follow).not.toHaveProperty("executor_binding");

    // Same Agent and Profile ids, another model: the card would start something it does not show, so it refuses.
    await db.pool.query("UPDATE agent_runtime_profiles SET model_name='model-b' WHERE agent_id='goal-agent'");
    const refused = await accept(drafted.proposal_id);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.body).toContain("information_follow_executor_changed");
    expect((await db.pool.query("SELECT count(*)::int n FROM source_goals")).rows[0].n).toBe(0);
    expect((await db.pool.query("SELECT count(*)::int n FROM runs WHERE contract_snapshot_json->'workflow_input_json'->'source_goal' IS NOT NULL")).rows[0].n).toBe(0);
    expect((await db.pool.query("SELECT status FROM proposals WHERE id=$1", [drafted.proposal_id])).rows[0].status).toBe("pending");
    // Asking again in the same conversation is a new card showing the current model, never the old pending one.
    const redrafted = await result(t, PROPOSE, { request: "Grid storage tenders" });
    expect(redrafted.proposal_id).not.toBe(drafted.proposal_id);
    expect((await db.pool.query("SELECT payload_json FROM proposals WHERE id=$1", [redrafted.proposal_id])).rows[0].payload_json.executor).toMatchObject({ model_name: "model-b" });
    const ok = await accept(redrafted.proposal_id);
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().data.result).toMatchObject({ mode: "created" });
    // A host or runtime change behind the same ids refuses the same way.
    const hostCard = await result(t, PROPOSE, { request: "Sodium ion cell launches" });
    await db.pool.query("UPDATE agent_runtime_profiles SET runtime_config_json=runtime_config_json || '{\"drift\":true}'::jsonb WHERE agent_id='goal-agent'");
    const drift = await accept(hostCard.proposal_id);
    expect(drift.statusCode).toBe(409);
    expect(drift.body).toContain("information_follow_executor_changed");
  });

  it("organises topics within a daily budget, records each change as the Agent's, and keeps it undoable", async () => {
    if (!db.available) return;
    const first = await goal(HOME, OWNER, "Agent memory");
    const second = await goal(HOME, OWNER, "Long-term memory for agents");
    const foreign = await goal(OUTSIDER_SPACE, OUTSIDER, "Not readable");
    const t = await turn({ space: HOME, user: OWNER, assistant: true, text: "Merge my two memory topics." });
    const merged = await result(t, RELATE, { action: "create", kind: "merged_into", from: { space_id: HOME, goal_id: second }, to: { space_id: HOME, goal_id: first }, reason: "Same subject" });
    expect(merged).toMatchObject({ ok: true, relation: { kind: "merged_into", status: "active", created_by: "agent", from_goal_id: second, to_goal_id: first } });
    const row = (await db.pool.query("SELECT created_by,created_run_id,reason FROM information_topic_relations WHERE id=$1", [merged.relation.relation_id])).rows[0];
    expect(row).toEqual({ created_by: "agent", created_run_id: t.id, reason: "Same subject" });
    // The same relation again changes nothing and costs nothing.
    const repeat = await result(t, RELATE, { action: "create", kind: "merged_into", from: { space_id: HOME, goal_id: second }, to: { space_id: HOME, goal_id: first }, reason: "Same subject" });
    expect(repeat.relation.relation_id).toBe(merged.relation.relation_id);
    expect(repeat.budget_remaining).toBe(merged.budget_remaining);
    // A topic the person does not read is refused without naming it; nothing is written.
    const refused = await result(t, RELATE, { action: "create", kind: "related", from: { space_id: HOME, goal_id: first }, to: { space_id: OUTSIDER_SPACE, goal_id: foreign }, reason: "x" });
    expect(refused).toMatchObject({ ok: false, error: "information_relation_refused" });
    expect(JSON.stringify(refused)).not.toContain("Not readable");
    // Split: undoing the merge is recorded as the Agent's too; the history keeps both.
    const split = await result(t, RELATE, { action: "revoke", relation_id: merged.relation.relation_id });
    expect(split.relation).toMatchObject({ status: "revoked", revoked_by: "agent" });
    expect((await db.pool.query("SELECT count(*)::int n FROM information_topic_relations WHERE owner_user_id=$1", [OWNER])).rows[0].n).toBe(1);
    // The budget: once the day's Agent changes are used up, nothing more changes.
    const personal = (await db.pool.query("SELECT space_id FROM information_topic_relations WHERE id=$1", [merged.relation.relation_id])).rows[0].space_id;
    for (let index = 0; index < 18; index += 1) {
      await db.pool.query(`INSERT INTO information_topic_relations (id,space_id,owner_user_id,kind,from_space_id,from_goal_id,to_space_id,to_goal_id,status,created_by,revoked_by,revoked_at,created_at)
        VALUES ($1,$2,$3,'related',$4,$5,$4,$6,'revoked','agent','person',now(),now())`, [randomUUID(), personal, OWNER, HOME, first, second]);
    }
    const exhausted = await result(t, RELATE, { action: "create", kind: "related", from: { space_id: HOME, goal_id: first }, to: { space_id: HOME, goal_id: second }, reason: "Related" });
    expect(exhausted).toMatchObject({ ok: false, error: "information_relation_budget_exhausted" });
    expect((await db.pool.query("SELECT count(*)::int n FROM information_topic_relations WHERE status='active' AND owner_user_id=$1", [OWNER])).rows[0].n).toBe(0);
  });
  it("runs two Assistant alert writes and the person's own page write of one person one after the other, never deadlocked", async () => {
    if (!db.available) return;
    const t = await turn({ space: HOME, user: OWNER, assistant: true, text: "Alert me about tenders and auctions." });
    const page = buildModuleServer(config, [informationCenterModule, systemActionsModule]);
    // The test holds the person's user row FOR SHARE (as every writer's person fence does) and the rule table in SHARE
    // mode, so each writer, on its own connection and idempotency key, goes as far as it can and waits; then all go on.
    const gate = await db.pool.connect();
    try {
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM users WHERE id=$1 FOR SHARE", [OWNER]);
      await gate.query("LOCK TABLE information_alert_rules IN SHARE MODE");
      __setAuthIdentityForTests({ spaceId: HOME, userId: OWNER });
      type Reply = { statusCode: number; body: string };
      let racing: Awaited<ReturnType<typeof startInLockOrder<Reply>>> = [];
      try {
        const tool = (keyword: string) => async (): Promise<Reply> => {
          const r = await t.call(ALERTS, { action: "create", rule: { kind: "keyword", keyword } });
          return { statusCode: r.statusCode, body: JSON.stringify(r.json()) };
        };
        racing = await startInLockOrder<Reply>(db.pool, [
          tool("tender"),
          tool("auction"),
          () => page.inject({ method: "POST", url: "/api/v1/me/information-center/alerts/rules", payload: { kind: "keyword", keyword: "lease" }, headers: { "idempotency-key": randomUUID() } }),
        ]);
      } finally { await rollBackAndRelease(gate); }
      const [one, two, own] = await Promise.all(racing.map(r => r.outcome));
      expect([one!.statusCode, two!.statusCode, own!.statusCode], `${one!.body}\n${two!.body}\n${own!.body}`).toEqual([200, 200, 201]);
      const remaining = [one!, two!].map(r => { const body = JSON.parse(r.body); return (body.data ?? body.result ?? body).budget_remaining; });
      expect(remaining, `${one!.body}\n${two!.body}`).toEqual([INFORMATION_AGENT_ALERT_DAILY_BUDGET - 1, INFORMATION_AGENT_ALERT_DAILY_BUDGET - 2]);
      expect((await db.pool.query("SELECT keyword,created_by FROM information_alert_rules WHERE user_id=$1 ORDER BY keyword", [OWNER])).rows)
        .toEqual([{ keyword: "auction", created_by: "agent" }, { keyword: "lease", created_by: "person" }, { keyword: "tender", created_by: "agent" }]);
    } finally { await page.close(); }
  });
  it("manages the person's own alerts in their Assistant turn: rules and settings only, never alerted results, within a budget", async () => {
    if (!db.available) return;
    const mine = await goal(HOME, OWNER, "Battery recycling");
    const foreign = await goal(OUTSIDER_SPACE, OUTSIDER, "Not readable");
    // Elsewhere (not the personal Assistant) the tool is refused.
    const plain = await turn({ space: HOME, user: OWNER, text: "Alert me about battery recycling." });
    expect((await plain.call(ALERTS, { action: "list" })).statusCode).not.toBe(200);
    const t = await turn({ space: HOME, user: OWNER, assistant: true, text: "Alert me about battery recycling and anything mentioning tender." });
    const topic = await result(t, ALERTS, { action: "create", rule: { kind: "topic", space_id: HOME, goal_id: mine } });
    expect(topic).toMatchObject({ ok: true, rules: [expect.objectContaining({ kind: "topic", goal_id: mine, status: "active", available: true })], recent_alerts: { sent: 0, waiting: 0 } });
    const keyword = await result(t, ALERTS, { action: "create", rule: { kind: "keyword", keyword: "tender" } });
    expect(keyword.rules).toHaveLength(2);
    expect((await db.pool.query("SELECT created_by,run_id FROM information_alert_rules WHERE goal_id=$1", [mine])).rows[0]).toEqual({ created_by: "agent", run_id: t.id });
    // A topic the person does not read is refused without naming it.
    const refused = await result(t, ALERTS, { action: "create", rule: { kind: "topic", space_id: OUTSIDER_SPACE, goal_id: foreign } });
    expect(refused).toMatchObject({ ok: false, error: "information_alert_refused" });
    expect(JSON.stringify(refused)).not.toContain("Not readable");
    // Pause, settings and cancel through the same writers as the person's own page.
    const ruleId = topic.rules[0].id;
    expect((await result(t, ALERTS, { action: "update", rule_id: ruleId, status: "paused" })).rules.find((r: { id: string }) => r.id === ruleId).status).toBe("paused");
    const quiet = await result(t, ALERTS, { action: "settings", settings: { proactive: false, quiet_hours: { enabled: true, start: "22:00", end: "07:30", time_zone: "Asia/Shanghai" } } });
    expect(quiet.settings).toMatchObject({ proactive: false, quiet_hours: { enabled: true, start: "22:00", end: "07:30", time_zone: "Asia/Shanghai" }, channels: { in_app: true, wechat: false } });
    const cancelled = await result(t, ALERTS, { action: "cancel", rule_id: ruleId });
    expect(cancelled.rules.map((r: { id: string }) => r.id)).not.toContain(ruleId);
    // The person reads the same state on their own page.
    const { readAlertOverview } = await import("../src/modules/informationCenter/alerts/read.js");
    expect(await readAlertOverview(db.pool, OWNER)).toMatchObject({ rules: [expect.objectContaining({ kind: "keyword", keyword: "tender" })], settings: { proactive: false } });
    // The model gets rules by id, never a topic's or Source's name (nothing here releases or records one).
    expect(JSON.stringify(await result(t, ALERTS, { action: "list" }))).not.toContain("Battery recycling");
    // A Source rule from the conversation: the Source is chosen from show follows, which names a topic's Source only
    // while the person reads it and it releases to this model (recorded as read); otherwise it is only counted.
    const feed = await source(HOME, OWNER, "Recycling Feed");
    await item(HOME, OWNER, feed, mine, { url: "https://paper.test/recycling", title: "Recycling note" });
    const readSources = async () => (await db.pool.query<{ resource_ids_json: string[] }>(
      "SELECT resource_ids_json FROM agent_data_read_logs WHERE run_id=$1 AND action_id=$2 AND resource_type='source_connection'", [t.id, READ])).rows.flatMap(row => row.resource_ids_json);
    const shown = (await result(t, READ, { show: "follows" })).follows.find((row: { goal_id: string }) => row.goal_id === mine);
    expect(shown).toMatchObject({ sources: [{ source_connection_id: feed, name: "Recycling Feed" }], sources_withheld: 0 });
    expect(await readSources()).toEqual([feed]);
    const bySource = await result(t, ALERTS, { action: "create", rule: { kind: "source", space_id: HOME, source_connection_id: feed } });
    expect(bySource.rules.find((r: { kind: string }) => r.kind === "source")).toMatchObject({ source_connection_id: feed, target_name: null, available: true });
    expect(JSON.stringify(bySource)).not.toContain("Recycling Feed");
    // No external model use for that Source: it is no longer named or offered, only counted, and nothing more is recorded.
    await setSourceConnectionPolicy(db.pool, feed, { spaceId: HOME, ownerUserId: OWNER, egress: "internal_only" });
    const withheld = await result(t, READ, { show: "follows" });
    expect(withheld.follows.find((row: { goal_id: string }) => row.goal_id === mine)).toMatchObject({ sources: [], sources_withheld: 1 });
    expect(JSON.stringify(withheld)).not.toContain("Recycling Feed");
    expect(await readSources()).toEqual([feed]);
    await db.pool.query("DELETE FROM information_alert_rules WHERE kind='source' AND user_id=$1", [OWNER]);
    // The budget: once the day's Agent changes are used up, nothing more changes (listing still answers).
    await db.pool.query("UPDATE information_alert_rules SET agent_changed_at=now() WHERE user_id=$1", [OWNER]);
    const personal = (await db.pool.query("SELECT space_id FROM information_alert_rules WHERE user_id=$1 LIMIT 1", [OWNER])).rows[0].space_id;
    for (let index = 0; index < 30; index += 1) {
      await db.pool.query(`INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,keyword,created_by,created_at,updated_at) VALUES ($1,$2,$3,'keyword','cancelled',$4,'agent',now(),now())`, [randomUUID(), OWNER, personal, `word${index}`]);
    }
    expect(await result(t, ALERTS, { action: "create", rule: { kind: "keyword", keyword: "auction" } })).toMatchObject({ ok: false, error: "information_alert_budget_exhausted" });
    expect(await result(t, ALERTS, { action: "list" })).toMatchObject({ ok: true, budget_remaining: 0 });
  });
});
