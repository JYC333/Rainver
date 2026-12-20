import { randomUUID } from "node:crypto";
import { beforeEach, expect, it } from "vitest";
import { originalMigrationStep } from "./support/originalMigrationStep.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";
import { seedAgentWithVersion, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { insertProposalRow } from "../src/modules/proposals/reviewPackets.js";

// Isolated upgrade drill for migration 0049 on real PostgreSQL: the one-time retirement of pre-upgrade user
// automation task configuration (owner decision A: no compatibility layer). Every category of the Schedule control
// coverage table is seeded with configuration, history and business data; the drill checks what is retired, what is
// kept, that a repeated run changes nothing and that a task created after the upgrade survives a repeated run.
// Nothing here touches a real instance: the database is the suite's own template copy.

const db = useTestDatabase(import.meta.filename);
const KEY = "project_collaboration_2026_12";
const migration = originalMigrationStep(49);
const retirement = migration.slice(migration.indexOf("DO $retire$"));
const run = () => db.pool.query(retirement);
// Migration 0056 (several monitorings per Project) converts the Project pointer 0049 cleared into monitorings and then
// drops it. This drill replays 0049 on the shape it ran on: the two pre-0056 columns are restored in this suite's own
// database copy, and 0056's conversion block is replayed after it.
const independentMonitorings = originalMigrationStep(56);
const convertMonitorings = independentMonitorings.slice(independentMonitorings.indexOf("DO $monitorings$"), independentMonitorings.indexOf("$monitorings$;") + "$monitorings$;".length);
const restorePre0056Columns = () => db.pool.query(`ALTER TABLE projects ADD COLUMN IF NOT EXISTS active_information_monitoring_version_id varchar(36),
  ADD COLUMN IF NOT EXISTS information_monitoring_paused integer DEFAULT 1 NOT NULL`);

let space: string, owner: string, peer: string, project: string, agent: string, session: string;

beforeEach(async () => {
  if (!db.available) return;
  await restorePre0056Columns();
  await resetTables(db.pool, ["spaces", "users", "credentials", "jobs", "scheduler_tasks", "settings", "upgrade_retirement_runs", "source_connectors", "source_providers"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); peer = randomUUID(); project = randomUUID(); agent = randomUUID(); session = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: peer });
  await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space, owner, name: "Agent" });
  await db.pool.query(`INSERT INTO sessions (id,space_id,user_id,project_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now())`, [session, space, owner, project]);
});

async function automation(input: { target?: string; config?: Record<string, unknown>; schedule?: boolean }): Promise<string> {
  const id = randomUUID();
  const config = { target_type: input.target ?? "agent_run", prompt: "Legacy prompt", ...(input.config ?? {}) };
  await db.pool.query(
    `INSERT INTO automations (id,space_id,owner_user_id,created_by_user_id,agent_id,project_id,name,trigger_type,status,config_json,created_at,updated_at)
     VALUES ($1,$2,$3,$3,$4,$5,'Legacy','${input.schedule ? "schedule" : "manual"}','active',$6::jsonb,now(),now())`,
    [id, space, owner, agent, project, JSON.stringify(config)]);
  await db.pool.query(
    `INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
     VALUES ($1,'automation',$2,'space',$3,$3,$4,'active',now()+interval '1 hour','{}','{}',now(),now())`, [randomUUID(), id, space, owner]);
  if (input.schedule) await db.pool.query(
    `INSERT INTO automation_credential_grants (id,space_id,automation_id,granted_by_user_id,status,created_at) VALUES ($1,$2,$3,$4,'active',now())`,
    [randomUUID(), space, id, owner]);
  return id;
}

async function seedLegacyWorld() {
  // automation: no history (deleted), with native history (archived in place), a queued fire, system rows kept.
  const bare = await automation({ schedule: true });
  const withHistory = await automation({ target: "knowledge_retrieval_maintenance", schedule: true });
  await db.pool.query(
    `INSERT INTO automation_runs (id,automation_id,target_type,native_status,native_result_json,native_started_at,native_ended_at,triggered_by_user_id,trigger_type,created_at)
     VALUES ($1,$2,'knowledge_retrieval_maintenance','succeeded','{"report":"kept"}',now(),now(),$3,'schedule',now())`, [randomUUID(), withHistory, owner]);
  const digest = await automation({ target: "information_digest", config: { prompt: undefined }, schedule: true });
  const bridge = await automation({ target: undefined, config: { target_type: undefined, purpose: "project_research_workflow_execution" } });
  const fireJob = randomUUID();
  await db.pool.query(
    `INSERT INTO jobs (id,job_type,status,priority,payload_json,space_id,user_id,attempts,max_attempts,scheduled_at,created_at,updated_at)
     VALUES ($1,'automation_fire','pending',0,$2::jsonb,$3,$4,0,1,now(),now(),now())`,
    [fireJob, JSON.stringify({ input: { space_id: space, automation_id: withHistory } }), space, owner]);

  // Gmail: a connection (kept), an on-demand grant (kept), a summary and an application rule with their consents.
  const credential = randomUUID(), mailbox = randomUUID();
  await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at)
    VALUES ($1,$2,$3,'Gmail','gmail_oauth','seeded:not-a-secret','[]'::jsonb,'{}'::jsonb,now(),now())`, [credential, space, owner]);
  await db.pool.query(`INSERT INTO gmail_connections (id,space_id,owner_user_id,google_subject,mailbox_email,credential_id,status,generation,granted_scopes,agent_read_enabled,connected_at,created_at,updated_at)
    VALUES ($1,$2,$3,'sub-1','owner@gmail.example',$4,'active',1,'["openid"]'::jsonb,true,now(),now(),now())`, [mailbox, space, owner, credential]);
  const grant = async (pluginId: string, purpose: string) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO plugin_data_grants (id,space_id,plugin_id,toolset,data_class,scope,data_owner_user_id,granted_by_user_id,plugin_version,authority_hash,expanded_json,status,
        project_id,connection_id,connection_generation,purpose,created_at,updated_at)
      VALUES ($1,$2,$3,'read','sensitive','project',$4,$4,'1',repeat('a',64),'{}'::jsonb,'active',$5,$6,1,$7,now(),now())`, [id, space, pluginId, owner, project, mailbox, purpose]);
    return id;
  };
  const onDemand = await grant("core:gmail", "on_demand_read");
  const applicationGrant = await grant("core:gmail_digest", "application_update");
  const gmailDigest = async (kind: string, grantId: string | null) => {
    const id = randomUUID();
    const application = kind === "application";
    await db.pool.query(`INSERT INTO gmail_digests (id,space_id,owner_user_id,gmail_connection_id,project_id,session_id,agent_id,proposal_id,kind,status,covered_until,grant_id,local_time,time_zone,effects,runtime_binding,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'active',now(),$10,$11,$12,$13::jsonb,$14::jsonb,now(),now())`,
      [id, space, owner, mailbox, project, session, agent, randomUUID(), kind, grantId, kind === "daily" ? "07:00" : null, kind === "daily" ? "UTC" : null,
        application ? '["offer"]' : null, application ? '{"agent_name":"A","model_label":"m"}' : null]);
    return id;
  };
  const application = await gmailDigest("application", applicationGrant);
  const daily = await gmailDigest("daily", null);
  const job = async (type: string, payload: Record<string, unknown>) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO jobs (id,job_type,status,priority,payload_json,space_id,user_id,attempts,max_attempts,scheduled_at,created_at,updated_at)
      VALUES ($1,$2,'pending',0,$3::jsonb,$4,$5,0,1,now(),now(),now())`, [id, type, JSON.stringify(payload), space, owner]);
    return id;
  };
  const monitor = randomUUID();
  await db.pool.query(`INSERT INTO gmail_monitor_rules (id,space_id,owner_user_id,gmail_connection_id,purpose,criteria,status,active_since,match_count,last_matched_at,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Inbox','{"label_any":["INBOX"]}'::jsonb,'active',now(),1,now(),now(),now())`, [monitor, space, owner, mailbox]);
  // Its real history: the match ledger row (cascades on a rule delete) and the rule summary's delivered item for it.
  const ruleDigest = await gmailDigest("rule", null);
  await db.pool.query(`INSERT INTO gmail_monitor_matches (rule_id,google_message_id,space_id,owner_user_id,matched_at) VALUES ($1,'18c0ffee',$2,$3,now())`, [monitor, space, owner]);

  // Capture report, PhD search, Sources rule / channel / topic, Project monitoring.
  await db.pool.query(`INSERT INTO settings (id,scope_type,scope_id,settings_key,settings_json,created_at,updated_at)
    VALUES ($1,'space_user',$2,'daily_capture_report.settings','{"enabled":true}'::jsonb,now(),now()),
           ($3,'space_user',$2,'other.settings','{"kept":true}'::jsonb,now(),now())`, [randomUUID(), `${space}:${owner}`, randomUUID()]);
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'daily_capture_report',$2,'space_user',$2,$3,$4,'active',now()+interval '1 hour','{"last_report_date":"2026-12-18"}','{}',now(),now()),
           ($5,'phd_opportunity_search',$6,'space',$3,$3,$4,'active',now()+interval '1 day','{}','{}',now(),now())`,
    [randomUUID(), `${space}:${owner}`, space, owner, randomUUID(), JSON.stringify([project, owner])]);
  const source = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, name: "Feed" });
  const channel = randomUUID();
  await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,schedule_rule_json,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Feed channel','feed','active','daily','{"schedule":{"kind":"calendar","times":["08:00"]}}'::jsonb,now(),now())`, [channel, space, source, owner]);
  const rule = async (name: string, input: Record<string, unknown>) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO source_post_processing_rules (id,space_id,source_channel_id,agent_id,name,created_by_user_id,responsible_user_id,project_id,status,trigger_type,input_config_json,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$6,$7,'active','items_materialized',$8::jsonb,now(),now())`, [id, space, channel, agent, name, owner, project, JSON.stringify(input)]);
    return id;
  };
  const userRule = await rule("Mine", {});
  const researchRule = await rule("Auto Research", { research_question_version: 1 });
  // Queued work of every category that would otherwise still run once after the upgrade.
  const ruleJob = await job("source_post_processing_event", { trigger_type: "schedule", rule_id: userRule, source_channel_id: channel });
  const manualRuleJob = await job("source_post_processing_event", { phase: "manual_run_once", user_id: owner, request: { rule_id: userRule } });
  const researchRuleJob = await job("source_post_processing_event", { trigger_type: "schedule", rule_id: researchRule, source_channel_id: channel });
  const monitoringJob = await job("project_information_monitoring", { operation_id: randomUUID(), project_id: project });
  const scan = async (metadata: Record<string, unknown>) => {
    const id = randomUUID();
    await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
      [id, space, source, JSON.stringify(metadata)]);
    return id;
  };
  const scheduledScan = await scan({ source_channel_id: channel });
  const backfillScan = await scan({ source_channel_id: channel, source_backfill_plan_id: randomUUID() });
  const goal = randomUUID();
  await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,intent_json,budget_json,status,created_at,updated_at)
    VALUES ($1,$2,$3,NULL,'{}'::jsonb,'{"interval_seconds":3600}'::jsonb,'running',now(),now())`, [goal, space, owner]);
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'source_goal_tick',$2,'space',$3,$3,$4,'active',now()+interval '1 hour','{}','{}',now(),now())`, [randomUUID(), goal, space, owner]);
  const version = randomUUID();
  await db.pool.query(`INSERT INTO project_information_monitoring_versions (id,space_id,project_id,version,config_json,config_hash,source_channel_id,created_by_user_id,created_at)
    VALUES ($1,$2,$3,1,'{"schedule":{"cron":"0 7 * * *"}}'::jsonb,repeat('b',64),$4,$5,now())`, [version, space, project, channel, owner]);
  await db.pool.query(`UPDATE projects SET active_information_monitoring_version_id=$2 WHERE id=$1`, [project, version]);
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'project_information_monitoring',$2,'space',$3,$3,$4,'active',now()+interval '1 hour','{}','{}',now(),now())`, [randomUUID(), project, space, owner]);

  // A pending card that would recreate a retired task, and an unrelated one.
  const card = async (type: string) => {
    const row = await insertProposalRow(db.pool, {
      spaceId: space, proposalType: type, title: "Card", summary: "Card", rationale: "Fixture", payload: {},
      ownerUserId: owner, createdByUserId: owner, visibility: "private", riskLevel: "low",
    });
    return row.id;
  };
  const staleCard = await card("gmail_digest_create");
  const otherCard = await card("memory_create");
  const monitorCard = await card("gmail_monitor_create");
  const recipeCard = await card("source_recipe_activation");
  return { monitor, ruleDigest, ruleJob, manualRuleJob, researchRuleJob, monitoringJob, scheduledScan, backfillScan, monitorCard, recipeCard, bare, withHistory, digest, bridge, fireJob, mailbox, onDemand, applicationGrant, application, daily, channel, source, userRule, researchRule, goal, version, staleCard, otherCard };
}

const one = async <T extends Record<string, unknown>>(sql: string, params: unknown[]) => (await db.pool.query<T>(sql, params)).rows[0];

it("retires every legacy user task once, keeps history, data, connections and independent grants, and never touches later tasks", async () => {
  if (!db.available) return;
  const w = await seedLegacyWorld();
  await run();

  // automation
  expect(await one(`SELECT 1 AS x FROM automations WHERE id=$1`, [w.bare])).toBeUndefined();
  expect(await one(`SELECT 1 AS x FROM scheduler_tasks WHERE task_key=$1`, [w.bare])).toBeUndefined();
  expect(await one(`SELECT status, config_json FROM automations WHERE id=$1`, [w.withHistory])).toEqual({
    status: "archived", config_json: { target_type: "knowledge_retrieval_maintenance", retired_by_upgrade: KEY },
  });
  expect(await one(`SELECT count(*)::int AS n FROM automation_runs WHERE automation_id=$1`, [w.withHistory])).toEqual({ n: 1 });
  expect(await one(`SELECT status FROM automation_credential_grants WHERE automation_id=$1`, [w.withHistory])).toEqual({ status: "revoked" });
  expect(await one(`SELECT status, next_run_at FROM scheduler_tasks WHERE task_key=$1`, [w.withHistory])).toEqual({ status: "archived", next_run_at: null });
  expect(await one(`SELECT status FROM jobs WHERE id=$1`, [w.fireJob])).toEqual({ status: "cancelled" });
  for (const kept of [w.digest, w.bridge]) {
    expect(await one(`SELECT status FROM automations WHERE id=$1`, [kept])).toEqual({ status: "active" });
  }
  expect(await one(`SELECT status FROM automation_credential_grants WHERE automation_id=$1`, [w.digest])).toEqual({ status: "active" });

  // Gmail
  for (const id of [w.application, w.daily]) {
    expect(await one(`SELECT status FROM gmail_digests WHERE id=$1`, [id])).toEqual({ status: "ended" });
  }
  expect(await one(`SELECT status FROM plugin_data_grants WHERE id=$1`, [w.applicationGrant])).toEqual({ status: "revoked" });
  expect(await one(`SELECT status FROM plugin_data_grants WHERE id=$1`, [w.onDemand])).toEqual({ status: "active" });
  expect(await one(`SELECT status FROM gmail_connections WHERE id=$1`, [w.mailbox])).toEqual({ status: "active" });
  // A monitor is retired in place, never deleted: its match ledger and the rule summary keep their history.
  expect(await one(`SELECT status, match_count FROM gmail_monitor_rules WHERE id=$1`, [w.monitor])).toEqual({ status: "retired", match_count: 1 });
  expect(await one(`SELECT google_message_id FROM gmail_monitor_matches WHERE rule_id=$1`, [w.monitor])).toEqual({ google_message_id: "18c0ffee" });
  expect(await one(`SELECT status FROM gmail_digests WHERE id=$1`, [w.ruleDigest])).toEqual({ status: "ended" });

  // Capture report, PhD search
  expect(await one(`SELECT settings_key FROM settings ORDER BY settings_key`, [])).toEqual({ settings_key: "other.settings" });
  expect(await one(`SELECT status, next_run_at, state_json FROM scheduler_tasks WHERE task_type='daily_capture_report'`, []))
    .toEqual({ status: "paused", next_run_at: null, state_json: { last_report_date: "2026-12-18" } });
  expect(await one(`SELECT 1 AS x FROM scheduler_tasks WHERE task_type='phd_opportunity_search'`, [])).toBeUndefined();

  // Sources and Project monitoring
  expect(await one(`SELECT status FROM source_post_processing_rules WHERE id=$1`, [w.userRule])).toEqual({ status: "archived" });
  expect(await one(`SELECT status FROM source_post_processing_rules WHERE id=$1`, [w.researchRule])).toEqual({ status: "active" });
  expect(await one(`SELECT status, fetch_frequency, schedule_rule_json FROM source_channels WHERE id=$1`, [w.channel]))
    .toEqual({ status: "active", fetch_frequency: "manual", schedule_rule_json: null });
  expect(await one(`SELECT status FROM source_connections WHERE id=$1`, [w.source])).toEqual({ status: "active" });
  expect(await one(`SELECT status, compatibility_json->>'retired_by_upgrade' AS retired FROM source_goals WHERE id=$1`, [w.goal]))
    .toEqual({ status: "paused", retired: KEY });
  expect(await one(`SELECT status FROM scheduler_tasks WHERE task_type='source_goal_tick'`, [])).toEqual({ status: "archived" });
  expect(await one(`SELECT active_information_monitoring_version_id AS v FROM projects WHERE id=$1`, [project])).toEqual({ v: null });
  expect(await one(`SELECT 1 AS x FROM project_information_monitoring_versions WHERE id=$1`, [w.version])).toEqual({ x: 1 });
  expect(await one(`SELECT 1 AS x FROM scheduler_tasks WHERE task_type='project_information_monitoring'`, [])).toBeUndefined();

  // Old queues: nothing scheduled before the upgrade still runs; Project Research intake and a Source backfill
  // (an independent authorization) keep theirs.
  for (const id of [w.ruleJob, w.manualRuleJob, w.monitoringJob]) {
    expect(await one(`SELECT status FROM jobs WHERE id=$1`, [id])).toEqual({ status: "cancelled" });
  }
  expect(await one(`SELECT status FROM jobs WHERE id=$1`, [w.researchRuleJob])).toEqual({ status: "pending" });
  expect(await one(`SELECT status, error_code FROM extraction_jobs WHERE id=$1`, [w.scheduledScan])).toEqual({ status: "skipped", error_code: "retired_by_upgrade" });
  expect(await one(`SELECT status FROM extraction_jobs WHERE id=$1`, [w.backfillScan])).toEqual({ status: "pending" });

  // Cards
  for (const id of [w.staleCard, w.monitorCard, w.recipeCard]) {
    expect(await one(`SELECT status FROM proposals WHERE id=$1`, [id])).toEqual({ status: "superseded" });
  }
  expect(await one(`SELECT status FROM proposals WHERE id=$1`, [w.otherCard])).toEqual({ status: "pending" });

  // The upgrade check reads the recorded counts.
  const marker = await one<{ summary_json: Record<string, number> }>(`SELECT summary_json FROM upgrade_retirement_runs WHERE key=$1`, [KEY]);
  expect(marker?.summary_json).toMatchObject({
    automations_deleted: 1, automations_archived_with_history: 1, automation_fire_jobs_cancelled: 1,
    gmail_digests_ended: 3, gmail_scheduled_consents_revoked: 1, gmail_monitors_retired: 1,
    project_monitoring_jobs_cancelled: 1, source_processing_jobs_cancelled: 2, source_scans_skipped: 1,
    daily_capture_report_settings_deleted: 1, phd_opportunity_searches_deleted: 1, project_monitoring_cleared: 1,
    source_processing_rules_archived: 1, source_channel_schedules_removed: 1, source_goals_retired: 1, pending_cards_superseded: 3,
  });

  // A task created after the upgrade, then a repeated run: nothing changes.
  const later = await automation({ schedule: true });
  await db.pool.query(`UPDATE source_channels SET fetch_frequency='daily' WHERE id=$1`, [w.channel]);
  await run();
  expect(await one(`SELECT status, config_json->>'prompt' AS prompt FROM automations WHERE id=$1`, [later])).toEqual({ status: "active", prompt: "Legacy prompt" });
  expect(await one(`SELECT fetch_frequency FROM source_channels WHERE id=$1`, [w.channel])).toEqual({ fetch_frequency: "daily" });
  expect(await one(`SELECT count(*)::int AS n FROM upgrade_retirement_runs`, [])).toEqual({ n: 1 });
});

it("turns only Project monitoring set up after the retirement into a monitoring (0056); retired configuration never comes back", async () => {
  if (!db.available) return;
  const w = await seedLegacyWorld();
  await run();
  // After the upgrade the Project sets monitoring up again (the pre-0056 shape: the Project pointer), with a scheduled
  // collection in progress whose idempotency key is the old per-Project form.
  const later = randomUUID(), operation = randomUUID();
  await db.pool.query(`INSERT INTO project_information_monitoring_versions (id,space_id,project_id,version,config_json,config_hash,source_channel_id,created_by_user_id,created_at)
    VALUES ($1,$2,$3,2,'{"schedule":{"cron":"0 8 * * *"}}'::jsonb,repeat('c',64),$4,$5,now()+interval '1 second')`, [later, space, project, w.channel, peer]);
  await db.pool.query(`UPDATE projects SET active_information_monitoring_version_id=$2,information_monitoring_paused=0 WHERE id=$1`, [project, later]);
  await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,state_json,metadata_json,created_at,updated_at)
    VALUES ($1,'project_information_monitoring',$2,'space',$3,$3,$4,'active',now()+interval '1 hour','{}','{}',now(),now())`, [randomUUID(), project, space, owner]);
  await db.pool.query(`INSERT INTO project_operations (id,space_id,project_id,kind,title,status,created_by_user_id,progress_json,created_at,updated_at)
    VALUES ($1,$2,$3,'custom','Collection','active',$4,$5::jsonb,now(),now())`,
    [operation, space, project, owner, JSON.stringify({ purpose: "information_monitoring", run_kind: "slot", version_id: later, idempotency: { key: "information_monitoring:slot-1", fingerprint: "f" } })]);

  await db.pool.query(convertMonitorings);

  const monitorings = (await db.pool.query(`SELECT id,active_version_id,paused,created_by_user_id FROM project_information_monitorings WHERE project_id=$1`, [project])).rows;
  expect(monitorings).toEqual([{ id: expect.any(String), active_version_id: later, paused: 0, created_by_user_id: peer }]);
  const monitoring = monitorings[0]!.id as string;
  // The configuration 0049 retired stays history that no monitoring reads, addresses or resumes.
  expect(await one(`SELECT monitoring_id FROM project_information_monitoring_versions WHERE id=$1`, [w.version])).toEqual({ monitoring_id: null });
  expect(await one(`SELECT monitoring_id FROM project_information_monitoring_versions WHERE id=$1`, [later])).toEqual({ monitoring_id: monitoring });
  const { monitoringOfVersion } = await import("../src/modules/projects/monitoring/monitorings.js");
  await expect(monitoringOfVersion(db.pool, space, project, w.version)).rejects.toMatchObject({ statusCode: 404 });
  expect(await monitoringOfVersion(db.pool, space, project, later)).toBe(monitoring);
  // Its schedule row and its collection are the monitoring's; the stopped slot keeps one identity (resumed, not doubled).
  expect((await db.pool.query(`SELECT task_key, metadata_json->>'project_id' AS project_id FROM scheduler_tasks WHERE task_type='project_information_monitoring'`)).rows)
    .toEqual([{ task_key: monitoring, project_id: project }]);
  expect(await one(`SELECT progress_json->>'monitoring_id' AS m, progress_json->'idempotency'->>'key' AS key FROM project_operations WHERE id=$1`, [operation]))
    .toEqual({ m: monitoring, key: `information_monitoring:${monitoring}:slot-1` });
});

it("rolls the whole retirement back when one step fails, leaving the configuration as it was", async () => {
  if (!db.available) return;
  const w = await seedLegacyWorld();
  await db.pool.query(`CREATE FUNCTION reject_retirement() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'retirement refused'; END $$`);
  await db.pool.query(`CREATE TRIGGER reject_retirement BEFORE UPDATE ON source_goals FOR EACH ROW EXECUTE FUNCTION reject_retirement()`);
  try {
    await expect(run()).rejects.toThrow("retirement refused");
  } finally {
    await db.pool.query(`DROP TRIGGER reject_retirement ON source_goals`);
    await db.pool.query(`DROP FUNCTION reject_retirement()`);
  }
  expect(await one(`SELECT status FROM automations WHERE id=$1`, [w.bare])).toEqual({ status: "active" });
  expect(await one(`SELECT status FROM gmail_digests WHERE id=$1`, [w.application])).toEqual({ status: "active" });
  expect(await one(`SELECT count(*)::int AS n FROM upgrade_retirement_runs`, [])).toEqual({ n: 0 });
  // After the cause is fixed the same run completes.
  await run();
  expect(await one(`SELECT 1 AS x FROM automations WHERE id=$1`, [w.bare])).toBeUndefined();
});

it("never lets a retired Automation be changed, resumed or run again", async () => {
  if (!db.available) return;
  const w = await seedLegacyWorld();
  await run();
  const { AutomationService } = await import("../src/modules/automations/service.js");
  const { PgAutomationRepository } = await import("../src/modules/automations/repository.js");
  const service = new AutomationService({} as never, new PgAutomationRepository(db.pool));
  await expect(service.update({ spaceId: space, automationId: w.withHistory, actorUserId: owner, body: { status: "active" } }))
    .rejects.toMatchObject({ statusCode: 409 });
  await expect(service.fire({ spaceId: space, automationId: w.withHistory, actorUserId: owner }))
    .rejects.toMatchObject({ statusCode: 409 });
  expect(await one(`SELECT status FROM automations WHERE id=$1`, [w.withHistory])).toEqual({ status: "archived" });
});

it("never brings a retired Gmail monitor or a superseded card back, and a new identical monitor is a new rule", async () => {
  if (!db.available) return;
  const w = await seedLegacyWorld();
  await run();
  const { setGmailMonitorStatusIn, listGmailMonitors } = await import("../src/modules/sources/gmail/gmailMonitors.js");
  const { identicalGmailMonitor } = await import("../src/modules/sources/gmail/gmailMonitorCriteria.js");
  const { loadConfig } = await import("../src/config.js");
  const { PgProposalApplyService } = await import("../src/modules/proposals/applyService.js");
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
  const identity = { spaceId: space, userId: owner };
  const tx = async <T>(fn: (client: import("pg").PoolClient) => Promise<T>) => {
    const client = await db.pool.connect();
    try { await client.query("BEGIN"); const out = await fn(client); await client.query("COMMIT"); return out; }
    catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
  };
  await expect(tx((client) => setGmailMonitorStatusIn(client, identity, w.monitor, "active"))).rejects.toMatchObject({ statusCode: 409 });
  expect(await one(`SELECT status FROM gmail_monitor_rules WHERE id=$1`, [w.monitor])).toEqual({ status: "retired" });
  // Not offered for reuse by a new card, not listed as a rule; its match stays in the owner's history.
  expect(await identicalGmailMonitor(db.pool, { spaceId: space, ownerUserId: owner, connectionId: w.mailbox, criteria: { label_any: ["INBOX"] } as never })).toBeNull();
  const list = await listGmailMonitors(db.pool, config, identity);
  expect(list.monitors).toEqual([]);
  expect(list.recent_matches.map((match) => match.monitor_id)).toEqual([w.monitor]);
  // A superseded card is not accepted again.
  for (const id of [w.monitorCard, w.staleCard]) {
    const outcome = await PgProposalApplyService.fromConfig(config).accept(id, identity).then((value) => ({ value }), (error: { statusCode?: number }) => ({ status: error.statusCode }));
    expect(outcome).not.toHaveProperty("value.status", "accepted");
    if ("status" in outcome) expect([404, 409]).toContain(outcome.status);
    expect(await one(`SELECT status FROM proposals WHERE id=$1`, [id])).toEqual({ status: "superseded" });
  }
  expect(await one(`SELECT count(*)::int AS n FROM gmail_monitor_rules`, [])).toEqual({ n: 1 });
});
