import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { MONITORING_CATEGORIES, WORK_KIND_REGISTRY, type MonitoringStatusListResult } from "@rainver/protocol";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";
import { WORK_SUBJECT_CATEGORIES, workCapabilityRefusal } from "../src/modules/access/workSubjects.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { routeWorkFailure } from "../src/modules/access/workFailureRouting.js";
import { seedAgentWithVersion, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
let space: string, owner: string, editor: string, reader: string, project: string, agent: string, folder: string;

const run = async (id: string, input: object, userId: string) =>
  (await operationRuntime(config())).execute(id, input, sessionActor({ spaceId: space, userId }), randomUUID(), randomUUID());
const control = (userId: string, input: object) => run("work.center.control", input, userId);
const list = async (userId: string, input: object = {}) => {
  const out = await run("monitoring.status.mine", input, userId);
  expect(out.http_status, JSON.stringify(out.body)).toBe(200);
  return (out.body as { data: MonitoringStatusListResult }).data;
};
const code = (out: { body: unknown }) => (out.body as { error?: { metadata?: { code?: string } } }).error?.metadata?.code;
const member = (user: string, role: "member" | "viewer") => db.pool.query(
  `INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,$5,'active',now(),now())
   ON CONFLICT (project_id,user_id) DO UPDATE SET role=EXCLUDED.role,status='active'`, [randomUUID(), space, project, user, role]);

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); editor = randomUUID(); reader = randomUUID(); project = randomUUID(); agent = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  for (const user of [editor, reader]) await seedSpaceMember(db.pool, { space, user });
  await member(editor, "member");
  await member(reader, "viewer");
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())`, [folder = randomUUID(), space, project, owner]);
  await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space, owner: editor, name: "Worker", now: new Date().toISOString() });
});

async function automation(input: { by: string; projectId: string | null; name: string }) {
  return (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: input.by, agentId: agent, name: input.name, projectId: input.projectId, projectFolderId: input.projectId ? folder : null,
    triggerType: "schedule", configJson: { target_type: "agent_run", prompt: "Check.", schedule: { kind: "interval", every_minutes: 60, anchor_at: new Date(Date.now() + 3_600_000).toISOString() } },
    preflightSnapshot: {} } as never)).id;
}

describe("automation center (ADR 0040 stage 2)", () => {
  it("registers every recurring kind with an ownership, trigger and operations, and loads a subject for each", () => {
    expect(Object.keys(WORK_KIND_REGISTRY).sort()).toEqual([...MONITORING_CATEGORIES].sort());
    expect([...WORK_SUBJECT_CATEGORIES].sort()).toEqual([...MONITORING_CATEGORIES].sort());
    for (const [category, kind] of Object.entries(WORK_KIND_REGISTRY)) {
      expect(kind.ownerships.length, category).toBeGreaterThan(0);
      if (kind.trigger === "event" || kind.trigger === "derived") expect(kind.operations, category).not.toContain("reschedule");
    }
  });

  it("lists a Project's work with each viewer's own decision and acts on it through the same path: its editors manage it, its creator nothing more, a reader and another person's own work never", async () => {
    const shared = await automation({ by: editor, projectId: project, name: "Project check" });
    const mine = await automation({ by: editor, projectId: null, name: "Personal" });
    const seen = async (user: string) => Object.fromEntries((await list(user, { categories: ["automation"] })).items.map((item) => [item.id, item.work]));

    // Each viewer sees the decision that applies to them; nothing yet ran, so nothing is verified.
    expect((await seen(owner))[shared]).toMatchObject({ ownership: "project", can_manage: true, operations: ["reschedule", "pause", "check_now"], verification: "unverified", project_id: project });
    expect((await seen(reader))[shared]).toMatchObject({ ownership: "project", can_manage: false, operations: [], reason: "project_write_required", next_step: "ask_project_editor" });
    expect(await seen(owner)).not.toHaveProperty(mine);
    expect((await seen(editor))[mine]).toMatchObject({ ownership: "personal", can_manage: true });

    // The Project owner — not its creator — pauses and resumes it on the center; the conversation reads the same state.
    const paused = await control(owner, { category: "automation", id: shared, operation: "pause" });
    expect(paused.http_status, JSON.stringify(paused.body)).toBe(200);
    expect((await new PgAutomationRepository(db.pool).get(space, shared))!.status).toBe("paused");
    expect((await seen(editor))[shared]).toMatchObject({ operations: ["reschedule", "resume"], executes: false, execute_reason: "paused" });
    expect((await control(owner, { category: "automation", id: shared, operation: "resume" })).http_status).toBe(200);

    // A reader is refused with the decision's reason and nothing changes; another person's own work is not even found.
    const refused = await control(reader, { category: "automation", id: shared, operation: "pause" });
    expect([refused.http_status, code(refused)]).toEqual([409, "schedule_not_manager"]);
    const hidden = await control(owner, { category: "automation", id: mine, operation: "pause" });
    expect([hidden.http_status, code(hidden)]).toEqual([409, "schedule_target_not_found"]);
    expect((await new PgAutomationRepository(db.pool).get(space, mine))!.status).toBe("active");

    // The creator who becomes a reader loses every right at once; the Project's work keeps running for its editors.
    await member(editor, "viewer");
    const creator = await control(editor, { category: "automation", id: shared, operation: "pause" });
    expect([creator.http_status, code(creator)]).toEqual([409, "schedule_not_manager"]);
    expect((await new PgAutomationRepository(db.pool).get(space, shared))!.status).toBe("active");
    const now = await control(owner, { category: "automation", id: shared, operation: "check_now" });
    expect(now.http_status, JSON.stringify(now.body)).toBe(200);

    // A reschedule changes the rule in place through the same adapter.
    const moved = await control(owner, { category: "automation", id: shared, operation: "reschedule", schedule: { kind: "interval", every_minutes: 90 } });
    expect(moved.http_status, JSON.stringify(moved.body)).toBe(200);
    expect((await new PgAutomationRepository(db.pool).get(space, shared))!.config_json).toMatchObject({ schedule: { kind: "interval", every_minutes: 90 } });
    // A malformed request is refused before anything runs.
    expect((await control(owner, { category: "automation", id: shared, operation: "reschedule" })).http_status).toBe(422);
  });

  it("offers each item's stored rule as it runs, a legacy cron with its zone included; a manual one has none", async () => {
    const legacy = await automation({ by: owner, projectId: null, name: "Legacy" });
    await db.pool.query(`UPDATE automations SET config_json=(config_json - 'schedule')||'{"cron":"15 7 * * 1-5","timezone":"Asia/Tokyo"}'::jsonb WHERE id=$1`, [legacy]);
    const manual = await automation({ by: owner, projectId: null, name: "Manual" });
    await db.pool.query(`UPDATE automations SET trigger_type='manual',config_json=config_json - 'schedule' WHERE id=$1`, [manual]);
    const rules = Object.fromEntries((await list(owner)).items.filter((item) => item.category === "automation").map((item) => [item.id, item.work?.schedule ?? null]));
    expect(rules[legacy]).toEqual({ kind: "cron", expressions: ["15 7 * * 1-5"], timezone: "Asia/Tokyo" });
    expect(rules[manual]).toBeNull();
  });

  it("refuses kinds without a clock with their reason, and unknown ids without revealing anything", async () => {
    const monitor = await control(owner, { category: "gmail_monitor", id: randomUUID(), operation: "check_now" });
    expect(monitor.http_status).toBe(422);
    const unknown = await control(owner, { category: "project_monitoring", id: randomUUID(), operation: "pause" });
    expect([unknown.http_status, code(unknown)]).toEqual([409, "schedule_target_not_found"]);
  });
});

describe("failure routing (ADR 0040 stage 2)", () => {
  const alerts = async () => (await db.pool.query<{ user_id: string; project_id: string | null; payload_json: Record<string, unknown>; content: string }>(
    `SELECT user_id,project_id,payload_json,content FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' ORDER BY user_id`, [space])).rows;
  const roles = async () => Object.fromEntries((await alerts()).map((row) => [row.user_id, row.payload_json.role]));

  it("sends a fault to whoever can fix its cause, content-free and once: managers of Project work, the credential holder, the environment's managers, the lead when it persists; personal work only to its owner", async () => {
    const admin = randomUUID();
    await seedSpaceMember(db.pool, { space, user: admin, role: "admin" });
    const shared = await automation({ by: editor, projectId: project, name: "Private title stays out" });

    // A fault of the work itself: its managers (the Project owner and the editor), never the reader or the admin.
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_config_invalid" });
    expect(await roles()).toEqual({ [owner]: "rule_manager", [editor]: "rule_manager" });
    // The same fault again adds and resurfaces nothing.
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_config_invalid" });
    expect(await alerts()).toHaveLength(2);
    expect(JSON.stringify(await alerts())).not.toContain("Private title stays out");

    // The environment failed: the Space's admins too, who do not read the Project and so are not told which.
    await db.pool.query(`DELETE FROM activity_records WHERE space_id=$1`, [space]);
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_execution_unavailable" });
    expect(await roles()).toEqual({ [owner]: "rule_manager", [editor]: "rule_manager", [admin]: "environment_manager" });
    expect((await alerts()).find((row) => row.user_id === admin)?.project_id).toBeNull();

    // A credential fault reaches the person it runs as first; a persistent one also the Project's lead.
    await db.pool.query(`DELETE FROM activity_records WHERE space_id=$1`, [space]);
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_credential_unavailable", persistent: true });
    // The lead also manages it: they hear of it as a manager and, separately, as its lead (a persistent failure is escalated
    // even to someone who already heard of it).
    const rolesOf = async (user: string) => (await alerts()).filter((row) => row.user_id === user).map((row) => row.payload_json.role).sort();
    expect(await rolesOf(owner)).toEqual(["project_lead", "rule_manager"]);
    expect(await rolesOf(editor)).toEqual(["credential_holder"]);
    await db.pool.query(`UPDATE projects SET owner_user_id=$2 WHERE id=$1`, [project, admin]);
    await db.pool.query(`DELETE FROM activity_records WHERE space_id=$1`, [space]);
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_fire_failed", persistent: true });
    expect(await rolesOf(admin)).toEqual(["project_lead", "rule_manager"]);
    // Not persistent: no escalation.
    await db.pool.query(`DELETE FROM activity_records WHERE space_id=$1`, [space]);
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: shared, code: "automation_fire_failed" });
    expect(await rolesOf(admin)).toEqual(["rule_manager"]);

    // Personal work: its owner only, whatever the cause.
    await db.pool.query(`DELETE FROM activity_records WHERE space_id=$1`, [space]);
    const personal = await automation({ by: reader, projectId: null, name: "Mine" });
    await routeWorkFailure(db.pool, { category: "automation", spaceId: space, id: personal, code: "automation_config_invalid" });
    expect(await roles()).toEqual({ [reader]: "rule_manager" });
  });

  it("inside a transaction, a failing alert write leaves the caller's transaction usable", async () => {
    const shared = await automation({ by: editor, projectId: project, name: "Check" });
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`ALTER TABLE activity_records ADD CONSTRAINT ck_test_block CHECK (activity_type <> 'operational_alert') NOT VALID`);
      expect(await routeWorkFailure(client, { category: "automation", spaceId: space, id: shared, code: "automation_config_invalid" })).toEqual([]);
      expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      await client.query("ROLLBACK");
    } finally { client.release(); }
  });
});

describe("Project scope of the center's Gmail items (ADR 0040)", () => {
  let mailbox: string, other: string, foreign: string;
  const session = async (projectId: string, by: string) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [id, space, by, projectId]);
    return id;
  };
  const digest = async (projectId: string, kind: "application" | "daily") => {
    const id = randomUUID();
    const grant = kind === "application" ? randomUUID() : null;
    if (grant) await db.pool.query(`INSERT INTO plugin_data_grants (id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,
        project_id,connection_id,connection_generation,purpose,subject_id,created_at,updated_at)
      VALUES ($1,$2,'core:gmail_digest','read','sensitive','project',$3,$3,'1',repeat('a',64),'{}'::jsonb,'active',$4,$5,1,'application_update',$6,now(),now())`, [grant, space, editor, projectId, mailbox, id]);
    // Private results (no notice conversation): the mailbox owner's own rule, even though it concerns the Project.
    await db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,grant_id,local_time,time_zone,effects,
        runtime_binding,notice_session_id,ownership,next_run_at,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',now(),$10,$11,$12,$13::jsonb,$14::jsonb,NULL,'personal',now()+interval '1 hour',now()-interval '1 day',now())`,
    [id, space, editor, mailbox, projectId, await session(projectId, editor), agent, randomUUID(), kind, grant, kind === "daily" ? "07:00" : null, kind === "daily" ? "UTC" : null,
      kind === "application" ? '["offer"]' : null, kind === "application" ? '{"agent_name":"A","model_label":"m"}' : null]);
    return id;
  };
  const ids = async (user: string, input: object = {}) => (await list(user, input)).items.map((item) => `${item.category}:${item.id}`).sort();
  const refused = async (user: string, input: object) => (await run("monitoring.status.mine", input, user)).http_status;

  beforeEach(async () => {
    if (!db.available) return;
    mailbox = randomUUID(); other = randomUUID(); foreign = randomUUID();
    for (const [id, by] of [[other, editor], [foreign, owner]] as const) await db.pool.query(
      `INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [id, space, by, `P ${id.slice(0, 6)}`]);
    const credential = randomUUID();
    await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at)
      VALUES ($1,$2,$3,'Gmail','gmail_oauth','seeded:not-a-secret','[]'::jsonb,'{}'::jsonb,now(),now())`, [credential, space, editor]);
    await db.pool.query(`INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,agent_read_enabled,connected_at,created_at,updated_at)
      VALUES ($1,$2,$3,'sub-1','editor@gmail.example',$4,'active',1,'["openid"]'::jsonb,true,now(),now(),now())`, [mailbox, space, editor, credential]);
  });

  it("lists a Project's items only within it, refuses a Project the person does not read, and drops bound items when they leave or it is deleted; mailbox monitors stay personal", async () => {
    const monitor = randomUUID();
    await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),0,now(),now())`, [monitor, space, editor, mailbox]);
    const summary = await digest(project, "daily"), updates = await digest(project, "application"), elsewhere = await digest(other, "daily");
    const kinds = { categories: ["gmail_monitor", "gmail_digest", "gmail_application_update", "automation"] };
    const elsewhereAutomation = await automation({ by: editor, projectId: other, name: "Other Project check" });

    expect(await ids(editor, kinds)).toEqual([`automation:${elsewhereAutomation}`, `gmail_application_update:${updates}`, `gmail_digest:${elsewhere}`, `gmail_digest:${summary}`,
      `gmail_monitor:${monitor}`].sort());
    // One Project: only its own items, counted within it — no mailbox monitor, no other Project's summary or Automation.
    const scoped = await list(editor, { ...kinds, project_id: project, scope: "project" });
    expect(scoped.items.map((item) => `${item.category}:${item.id}`).sort()).toEqual([`gmail_application_update:${updates}`, `gmail_digest:${summary}`]);
    expect(scoped.counts).toEqual({ gmail_application_update: 1, gmail_digest: 1, gmail_monitor: 0, automation: 0 });
    // A Project the person does not read, or none at all, answers nothing — never their Space-wide work instead.
    expect(await refused(editor, { ...kinds, project_id: foreign, scope: "project" })).toBe(404);
    expect(await refused(editor, { ...kinds, project_id: randomUUID(), scope: "project" })).toBe(404);
    // The owner-only panel of a conversation in a Project it no longer reads is refused alike, never widened.
    expect(await refused(editor, { ...kinds, project_id: foreign })).toBe(404);
    // In a Project's conversation, the owner-only panel still lists the person's own mailbox monitor (their own work).
    expect(await ids(editor, { ...kinds, project_id: project })).toContain(`gmail_monitor:${monitor}`);
    expect(await refused(editor, { ...kinds, scope: "project" })).toBe(422);
    // A reader of the Project sees none of the member's private rules that merely concern it.
    expect(await ids(reader, { ...kinds, project_id: project, scope: "project" })).toEqual([]);
    expect(await ids(reader, kinds)).toEqual([]);

    // The mailbox owner leaves the Project: its bound summary and rule leave their center at once; their own monitor and
    // other Project's items stay, and the Project itself is refused.
    await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, editor]);
    expect(await ids(editor, kinds)).toEqual([`automation:${elsewhereAutomation}`, `gmail_digest:${elsewhere}`, `gmail_monitor:${monitor}`].sort());
    expect(await refused(editor, { ...kinds, project_id: project, scope: "project" })).toBe(404);
    // A deleted Project's items go too, and it can no longer be asked for.
    await db.pool.query(`UPDATE projects SET deleted_at=now(),status='deleted' WHERE id=$1`, [other]);
    expect(await ids(editor, kinds)).toEqual([`gmail_monitor:${monitor}`]);
    expect(await refused(editor, { ...kinds, project_id: other, scope: "project" })).toBe(404);
  });
});

describe("Project scope of the center's Source channels and PhD searches (ADR 0040)", () => {
  it("reads a Project's channels and searches within it before the bound: another Project's 200+ items neither crowd them out nor show in its counts", async () => {
    const other = randomUUID();
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Elsewhere','active',now(),now())`, [other, space, editor]);
    const source = async (projectId: string) => {
      const id = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: editor, name: `Feed ${projectId.slice(0, 6)}` });
      await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [id, projectId]);
      return id;
    };
    const elsewhere = await source(other), here = await source(project);
    // 201 older channels and searches of the other Project come first in the read order.
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      SELECT gen_random_uuid()::text,$1,$2,$3,'Elsewhere '||n,'feed','active','daily',now()-interval '1 day'+n*interval '1 second',now() FROM generate_series(1,201) n`, [space, elsewhere, editor]);
    const searchMeta = (projectId: string) => JSON.stringify({ project_id: projectId, frequency: "weekly", timezone: "UTC", criteria: {}, revision: randomUUID() });
    await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
      SELECT gen_random_uuid(),'phd_opportunity_search',$4||':'||n,'space',$1,$1,$2,'active',now()+interval '1 day','{}',$3::jsonb,now()-interval '1 day'+n*interval '1 second',now() FROM generate_series(1,201) n`,
    [space, editor, searchMeta(other), other]);
    const channel = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Here','feed','active','daily',now(),now())`, [channel, space, here, editor]);
    const search = (await db.pool.query<{ id: string }>(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
      VALUES (gen_random_uuid(),'phd_opportunity_search',$4,'space',$1,$1,$2,'active',now()+interval '1 day','{}',$3::jsonb,now(),now()) RETURNING id::text`,
    [space, editor, searchMeta(project), JSON.stringify([project, editor])])).rows[0]!.id;
    const kinds = { categories: ["source_channel", "phd_opportunity_search"] };

    // Space-wide the person's own read is bounded (and says so).
    expect((await list(editor, kinds)).truncated.sort()).toEqual(["phd_opportunity_search", "source_channel"]);
    // One Project: its own channel and search are read, counted alone, and nothing is reported truncated.
    const scoped = await list(editor, { ...kinds, project_id: project, scope: "project" });
    expect(scoped.items.map((item) => `${item.category}:${item.id}`).sort()).toEqual([`phd_opportunity_search:${search}`, `source_channel:${channel}`]);
    expect(scoped.counts).toEqual({ source_channel: 1, phd_opportunity_search: 1 });
    expect(scoped.truncated).toEqual([]);
    expect(JSON.stringify(scoped)).not.toContain("Elsewhere");
    // The other Project's view is its own and still bounded.
    const crowded = await list(editor, { ...kinds, project_id: other, scope: "project" });
    expect(crowded.items.some((item) => item.id === channel || item.id === search)).toBe(false);
  });

  it("decides a channel's scan on its Source as stored: a paused or soft-deleted Source refuses it, an active one runs", async () => {
    const connection = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: editor });
    await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [connection, project]);
    const channel = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Scan','feed','active','daily',now(),now())`, [channel, space, connection, editor]);
    const reason = async () => (await workCapabilityRefusal(db.pool, "source_channel", space, channel, "execute"))?.decision.reason ?? null;
    expect(await reason()).toBeNull();
    await db.pool.query(`UPDATE source_connections SET status='paused' WHERE id=$1`, [connection]);
    expect(await reason()).toBe("paused");
    await db.pool.query(`UPDATE source_connections SET status='active',deleted_at=now() WHERE id=$1`, [connection]);
    expect(await reason()).toBe("stopped");
    await db.pool.query(`UPDATE source_connections SET deleted_at=NULL WHERE id=$1`, [connection]);
    expect(await reason()).toBeNull();
    // The channel's own pause still pauses it on an active Source.
    await db.pool.query(`UPDATE source_channels SET status='paused' WHERE id=$1`, [channel]);
    expect(await reason()).toBe("paused");
  });
});
