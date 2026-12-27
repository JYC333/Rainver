import { workConfigVersion } from "../src/modules/access/workRunRead.js";
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MONITORING_CATEGORIES, type MonitoringStatusListResult } from "@rainver/protocol";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";
import { workCapabilityRefusal } from "../src/modules/access/workSubjects.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { clearWorkFailure, escalatePersistentWorkFailures, recordSafely, recordWorkFailure, recordWorkRunFinished, recordWorkRunStarted, workRunFinished, workRunStarted, WORK_FAILURE_PERSISTENT_MS } from "../src/modules/access/workRuns.js";
import { seedAgentWithVersion, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { watchSavepoints } from "./support/savepointWatch.js";
import { queryableState } from "../src/db/transactionState.js";
import { bestEffortStep } from "../src/modules/routeUtils/common.js";
import { retainSafely } from "../src/modules/informationCenter/library/intake.js";
import { operationTransaction } from "../src/db/operationTransaction.js";

// ADR 0040 stage 2, first verification and history: run records written where a run starts and ends, verification read
// only from runs of the current version, what triggered the proving run shown, failures timed from themselves.

const db = useTestDatabase(import.meta.filename);
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
let space: string, owner: string, editor: string, project: string, agent: string, folder: string;

const list = async (userId: string) => {
  const out = await (await operationRuntime(config())).execute("monitoring.status.mine", {}, sessionActor({ spaceId: space, userId }), randomUUID(), randomUUID());
  expect(out.http_status, JSON.stringify(out.body)).toBe(200);
  return (out.body as { data: MonitoringStatusListResult }).data;
};
const workOf = async (id: string, userId = editor) => (await list(userId)).items.find((item) => item.id === id)!.work!;
const alerts = async () => (await db.pool.query<{ user_id: string; payload_json: { role: string; code: string } }>(
  `SELECT user_id,payload_json FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' ORDER BY user_id`, [space])).rows;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "jobs"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); editor = randomUUID(); project = randomUUID(); agent = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await seedSpaceMember(db.pool, { space, user: editor });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`,
    [randomUUID(), space, project, editor]);
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())`, [folder = randomUUID(), space, project, owner]);
  await seedAgentWithVersion(db.pool, { agent, version: randomUUID(), space, owner: editor, name: "Worker", now: new Date().toISOString() });
});

async function automation(): Promise<string> {
  return (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: editor, agentId: agent, name: "Weekly", projectId: project, projectFolderId: folder,
    triggerType: "schedule", configJson: { target_type: "agent_run", prompt: "Check.", schedule: { kind: "interval", every_minutes: 90, anchor_at: new Date(Date.now() + 3_600_000).toISOString(), timezone: "Europe/Berlin" } },
    preflightSnapshot: {} } as never)).id;
}
const runOf = (id: string) => ({ spaceId: space, category: "automation" as const, itemId: id });

describe("work run records (ADR 0040 stage 2)", () => {
  it("reads every kind's configuration version without failing its transaction", async () => {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      for (const category of MONITORING_CATEGORIES) await workConfigVersion(client, category, space, randomUUID());
      expect((await client.query("SELECT 1 AS ok")).rows).toEqual([{ ok: 1 }]);
      await client.query("ROLLBACK");
    } finally { client.release(); }
  });

  it("is unverified until a run of its current version proves it; a manual check proves only itself; a change starts afresh; history is content-free", async () => {
    const id = await automation();
    let work = await workOf(id);
    expect(work).toMatchObject({ verification: "unverified", verified_by: null, history: [],
      schedule: { kind: "interval", every_minutes: 90, timezone: "Europe/Berlin" } });

    // Started, not finished: running. A finish is idempotent per run, and a second start of the same run adds nothing.
    await workRunStarted(db.pool, { ...runOf(id), trigger: "manual", runKey: "r1" });
    await workRunStarted(db.pool, { ...runOf(id), trigger: "manual", runKey: "r1" });
    expect((await workOf(id)).verification).toBe("running");
    await Promise.all([1, 2, 3].map(() => workRunFinished(db.pool, { ...runOf(id), trigger: "manual", runKey: "r1", outcome: "no_match" })));
    work = await workOf(id);
    expect(work).toMatchObject({ verification: "checked_no_match", verified_by: "manual" });
    expect(work.history).toHaveLength(1);
    expect(JSON.stringify(work.history)).not.toContain("Check.");

    // A rescheduling is not a new version: the proof stands.
    await db.pool.query(`UPDATE automations SET config_json=jsonb_set(config_json,'{schedule,every_minutes}','45') WHERE id=$1`, [id]);
    expect((await workOf(id)).verification).toBe("checked_no_match");
    // A change of what it does is: unverified again, and the earlier run is marked as of an earlier version.
    await db.pool.query(`UPDATE automations SET config_json=jsonb_set(config_json,'{prompt}','"Check more."') WHERE id=$1`, [id]);
    work = await workOf(id);
    expect(work).toMatchObject({ verification: "unverified", verified_by: null });
    expect(work.history[0]).toMatchObject({ trigger: "manual", outcome: "no_match", current_version: false });

    // A scheduled run of the new version that wrote proves it, by its schedule.
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "r2" });
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "r2", outcome: "wrote" });
    expect(await workOf(id)).toMatchObject({ verification: "wrote", verified_by: "scheduled" });
  });

  it("a run whose start was recorded but whose result never was stays running, never 'no match'; a run of a superseded version proves nothing now", async () => {
    const id = await automation();
    const version = (await workConfigVersion(db.pool, "automation", space, id))!;
    await recordWorkRunStarted(db.pool, { ...runOf(id), configVersion: version, trigger: "scheduled", runKey: "lost" });
    expect((await workOf(id)).verification).toBe("running");
    await recordWorkRunFinished(db.pool, { ...runOf(id), configVersion: "an-older-version", trigger: "scheduled", runKey: "old", outcome: "wrote" });
    expect((await workOf(id)).verification).toBe("running");
    // A recording fault inside a caller's transaction never undoes the caller's work.
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("CREATE TEMP TABLE caller_work (x int) ON COMMIT DROP");
      await client.query("INSERT INTO caller_work VALUES (1)");
      await recordWorkRunFinished(client, { ...runOf(id), configVersion: version, trigger: "push" as never, runKey: "x".repeat(10), outcome: "bogus" as never });
      expect((await client.query("SELECT count(*)::int AS n FROM caller_work")).rows[0].n).toBe(1);
      await client.query("ROLLBACK");
    } finally { client.release(); }
  });

  it("times a failure from the failure itself: the Project lead hears once after a day even when they manage it, closing alerts changes nothing, success resets it", async () => {
    const id = await automation();
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
    expect((await alerts()).map((row) => [row.user_id, row.payload_json.role])).toEqual(expect.arrayContaining([[owner, "rule_manager"], [editor, "rule_manager"]]));
    expect((await alerts()).some((row) => row.payload_json.role === "project_lead")).toBe(false);
    // The owner closes every alert: the failure's age is unchanged.
    await db.pool.query(`UPDATE activity_records SET discarded_at=now() WHERE space_id=$1`, [space]);
    await db.pool.query(`UPDATE work_failure_states SET first_failed_at=now()-make_interval(secs=>$2::double precision/1000+60) WHERE item_id=$1`, [id, WORK_FAILURE_PERSISTENT_MS]);
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
    const leads = (await alerts()).filter((row) => row.payload_json.role === "project_lead");
    expect(leads.map((row) => row.user_id)).toEqual([owner]);
    // Once only.
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
    expect((await alerts()).filter((row) => row.payload_json.role === "project_lead")).toHaveLength(1);
    // A success (its start recorded) clears it; the next failure is timed from itself.
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "ok" });
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "ok", outcome: "wrote" });
    expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [id])).rows).toHaveLength(0);
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "bad", outcome: "failed", failureCode: "automation_run_failed" });
    const state = (await db.pool.query<{ first_failed_at: Date; escalated_at: Date | null }>(`SELECT first_failed_at,escalated_at FROM work_failure_states WHERE item_id=$1`, [id])).rows[0]!;
    expect(Date.now() - new Date(state.first_failed_at).getTime()).toBeLessThan(60_000);
    expect(state.escalated_at).toBeNull();
    expect(JSON.stringify(await alerts())).not.toContain("Check.");
  });

  it("escalates a failure open a day from the scheduler with no new attempt, once even when swept twice at once; a new code is timed from itself and archives the old alerts; a stale success clears no newer failure; recovery archives its alerts", async () => {
    const id = await automation();
    const open = async () => (await db.pool.query<{ payload_json: { code: string; role: string }; user_id: string }>(
      `SELECT user_id,payload_json FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' AND status<>'archived' ORDER BY user_id`, [space])).rows;
    const backdate = () => db.pool.query(`UPDATE work_failure_states SET first_failed_at=now()-make_interval(secs=>$2::double precision/1000+60) WHERE item_id=$1`, [id, WORK_FAILURE_PERSISTENT_MS]);
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
    await backdate();
    // Nothing tries again; the existing scheduler's sweep escalates it, once, also when two sweeps run together.
    const swept = await Promise.all([escalatePersistentWorkFailures(db.pool), escalatePersistentWorkFailures(db.pool)]);
    expect(swept.reduce((a, b) => a + b, 0)).toBe(1);
    expect(await escalatePersistentWorkFailures(db.pool)).toBe(0);
    expect((await open()).filter((row) => row.payload_json.role === "project_lead").map((row) => row.user_id)).toEqual([owner]);

    // A run that started before the next failure finishes late with success: it clears nothing newer.
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "stale" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The fault changes code: timed from itself, not escalated yet, and the old code's alerts are archived.
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_execution_unavailable" });
    const state = (await db.pool.query<{ first_failed_at: Date; escalated_at: Date | null; code: string }>(`SELECT first_failed_at,escalated_at,code FROM work_failure_states WHERE item_id=$1`, [id])).rows[0]!;
    expect(state).toMatchObject({ code: "automation_execution_unavailable", escalated_at: null });
    expect(Date.now() - new Date(state.first_failed_at).getTime()).toBeLessThan(60_000);
    expect(new Set((await open()).map((row) => row.payload_json.code))).toEqual(new Set(["automation_execution_unavailable"]));
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "stale", outcome: "wrote" });
    expect((await db.pool.query(`SELECT code FROM work_failure_states WHERE item_id=$1`, [id])).rows).toEqual([{ code: "automation_execution_unavailable" }]);
    // A run that started after it succeeds: the failure ends and its alerts are archived (they stay as history).
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "fresh" });
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "fresh", outcome: "no_match" });
    expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [id])).rowCount).toBe(0);
    expect(await open()).toEqual([]);
    expect((await alerts()).length).toBeGreaterThan(0);
  });

  it("escalates under the item's own lock: an item a clearing holds is left to the next sweep, a cleared one sends no late alert, and a sweep racing a success never deadlocks or leaves an open lead alert", async () => {
    const id = await automation();
    const lead = async () => (await db.pool.query(`SELECT status FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' AND payload_json->>'role'='project_lead'`, [space])).rows;
    const openAlerts = async () => (await db.pool.query(`SELECT 1 FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure' AND status<>'archived'`, [space])).rows;
    const backdate = () => db.pool.query(`UPDATE work_failure_states SET first_failed_at=now()-make_interval(secs=>$2::double precision/1000+60) WHERE item_id=$1`, [id, WORK_FAILURE_PERSISTENT_MS]);
    await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
    await backdate();
    // A success is clearing it (holding the item's lock): the sweep does not wait, escalates nothing, and after the
    // clearing commits there is nothing left to escalate — no stale lead alert.
    const clearing = await db.pool.connect();
    try {
      await clearing.query("BEGIN");
      await clearing.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`work_failure:${space}:automation:${id}`]);
      expect(await escalatePersistentWorkFailures(db.pool)).toBe(0);
      await clearing.query(`DELETE FROM work_failure_states WHERE item_id=$1`, [id]);
      await clearing.query("COMMIT");
    } finally { clearing.release(); }
    expect(await escalatePersistentWorkFailures(db.pool)).toBe(0);
    expect(await lead()).toEqual([]);
    // Raced for real, several times: whichever wins, the end is consistent and nothing deadlocks.
    for (let round = 0; round < 5; round += 1) {
      await recordWorkFailure(db.pool, { ...runOf(id), code: "automation_config_invalid" });
      await backdate();
      await Promise.all([escalatePersistentWorkFailures(db.pool), clearWorkFailure(db.pool, space, "automation", id)]);
      expect((await db.pool.query(`SELECT 1 FROM work_failure_states WHERE item_id=$1`, [id])).rowCount).toBe(0);
      expect(await openAlerts()).toEqual([]);
    }
  });

  it("records an Automation's real native and Agent runs through its own write paths", async () => {
    const id = await automation();
    const repo = new PgAutomationRepository(db.pool);
    const native = await repo.createAutomationRun({ automationId: id, targetType: "information_digest" as never, runId: null, triggeredByUserId: editor, triggerType: "manual", preflightSnapshot: {} });
    expect((await workOf(id)).verification).toBe("running");
    await repo.completeNativeAutomationRun({ automationRunId: native, status: "succeeded", result: { item_count: 0 } });
    expect(await workOf(id)).toMatchObject({ verification: "checked_no_match", verified_by: "manual" });
    const second = await repo.createAutomationRun({ automationId: id, targetType: "information_digest" as never, runId: null, triggeredByUserId: editor, triggerType: "schedule", preflightSnapshot: {} });
    await repo.completeNativeAutomationRun({ automationRunId: second, status: "failed", error: { error_code: "information_digest_automation_failed" } });
    const work = await workOf(id);
    expect(work).toMatchObject({ verification: "failed", verified_by: "scheduled" });
    expect(work.history[0]).toMatchObject({ outcome: "failed", failure_code: "information_digest_automation_failed", trigger: "scheduled" });
    expect((await db.pool.query(`SELECT code FROM work_failure_states WHERE item_id=$1`, [id])).rows).toEqual([{ code: "information_digest_automation_failed" }]);
  });

  it("a finish whose start was never recorded proves nothing for the current version; a change mid-run keeps the version it ran; a skip and an unknown success are no 'no match'", async () => {
    const id = await automation();
    // Only a finish (its start lost): recorded, but never as the current version — a change while it ran could hide behind it.
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "finish-only", outcome: "wrote" });
    expect((await db.pool.query(`SELECT config_version FROM work_run_records WHERE run_key='finish-only'`)).rows).toEqual([{ config_version: "start_unrecorded" }]);
    expect((await workOf(id)).verification).toBe("unverified");
    // Started on one version, changed while running, finished: it proves the version it ran, not the new one.
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "mid" });
    await db.pool.query(`UPDATE automations SET config_json=jsonb_set(config_json,'{prompt}','"Changed mid-run."') WHERE id=$1`, [id]);
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: "mid", outcome: "wrote" });
    expect(await workOf(id)).toMatchObject({ verification: "unverified", history: [expect.objectContaining({ outcome: "wrote", current_version: false }), expect.anything()] });
    // A native target's skip, or a success that says nothing of what it found, is no evidence; an explicit zero count is.
    const repo = new PgAutomationRepository(db.pool);
    for (const [status, result, expected] of [["skipped", { item_count: 0 }, "unverified"], ["succeeded", {}, "unverified"], ["succeeded", { item_count: 0 }, "checked_no_match"]] as const) {
      const run = await repo.createAutomationRun({ automationId: id, targetType: "information_digest" as never, runId: null, triggeredByUserId: editor, triggerType: "manual", preflightSnapshot: {} });
      await repo.completeNativeAutomationRun({ automationRunId: run, status, result } as never);
      expect((await workOf(id)).verification).toBe(expected);
    }
  });

  it("routes a daily report failure to its owner from the setting alone, and reads a fault reason of Project monitoring as a failure", async () => {
    const settings = randomUUID();
    await db.pool.query(`INSERT INTO settings (id,scope_type,scope_id,settings_key,settings_json,created_at,updated_at)
      VALUES ($1,'space_user',$2,'daily_capture_report.settings','{"enabled":true}'::jsonb,now(),now())`, [settings, `${space}:${owner}`]);
    await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,state_json,metadata_json,created_at,updated_at)
      VALUES ($1,'daily_capture_report',$2,'space_user',$3,$3,$4,'active','{}'::jsonb,'{}'::jsonb,now(),now())`, [randomUUID(), `${space}:${owner}`, space, owner]);
    await workRunFinished(db.pool, { spaceId: space, category: "daily_capture_report", itemId: settings, trigger: "scheduled", runKey: `daily_report_slot:${settings}:1`,
      outcome: "failed", failureCode: "daily_report_refused" });
    const routed = (await alerts()).filter((a) => a.payload_json.code === "daily_report_refused");
    expect(routed.map((a) => a.user_id)).toEqual([owner]);
    expect((await db.pool.query(`SELECT outcome,trigger_source FROM work_run_records WHERE item_id=$1`, [settings])).rows).toEqual([{ outcome: "failed", trigger_source: "scheduled" }]);
    const { isMonitoringFailureReason } = await import("../src/modules/projects/monitoring/failureReasons.js");
    expect(["processing_failed", "source_unavailable", "permission_revoked"].map(isMonitoringFailureReason)).toEqual([true, true, true]);
    expect(["daily_cap_reached", "partial_coverage", null].map(isMonitoringFailureReason)).toEqual([false, false, false]);
  });

  it("scans a channel only within its connection's real scope: a Project Source's channel stops while its Project is archived or its creator no longer reads it, and an archived connection stops it", async () => {
    const connection = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: editor });
    await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [connection, project]);
    const channel = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,endpoint_url,query_json,provider_query_json,query_fingerprint,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Feed','feed','https://feed.invalid/x','{}'::jsonb,'{}'::jsonb,'fp','active','daily',now(),now())`, [channel, space, connection, editor]);
    const refusal = async () => (await workCapabilityRefusal(db.pool, "source_channel", space, channel, "execute"))?.decision.reason ?? null;
    expect(await refusal()).toBeNull();
    await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [project]);
    expect(await refusal()).toBe("project_not_active");
    await db.pool.query(`UPDATE projects SET status='active' WHERE id=$1`, [project]);
    expect(await refusal()).toBeNull();
    await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, editor]);
    expect(await refusal()).toBe("project_read_required");
    await db.pool.query(`UPDATE project_members SET status='active' WHERE project_id=$1 AND user_id=$2`, [project, editor]);
    await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [connection]);
    expect(await refusal()).toBe("stopped");
  });

  it("lets a Project Automation execute only while it is active, its Project active and its responsible person's authority live, whoever created it", async () => {
    const { assertWorkExecutes } = await import("../src/modules/access/workSubjects.js");
    const id = await automation();
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).resolves.toBeUndefined();
    // Who created it plays no part: handed over to the Project owner (now its responsible person), the editor who set it
    // up leaving the Project stops nothing.
    await db.pool.query(`UPDATE automations SET owner_user_id=$2,created_by_user_id=$3 WHERE id=$1`, [id, owner, editor]);
    await db.pool.query(`UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2`, [project, editor]);
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).resolves.toBeUndefined();
    // The person it runs under losing the Project is a lost basis: no manager's or Space admin's authority stands in.
    await db.pool.query(`UPDATE automations SET owner_user_id=$2 WHERE id=$1`, [id, editor]);
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).rejects.toMatchObject({ decision: { capability: "execute", reason: "resource_owner_left" } });
    await db.pool.query(`UPDATE automations SET owner_user_id=$2 WHERE id=$1`, [id, owner]);
    await db.pool.query(`UPDATE automations SET status='paused' WHERE id=$1`, [id]);
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).rejects.toMatchObject({ decision: { capability: "execute", reason: "paused" } });
    await db.pool.query(`UPDATE automations SET status='active' WHERE id=$1`, [id]);
    await db.pool.query(`UPDATE projects SET status='archived',archived_at=now() WHERE id=$1`, [project]);
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).rejects.toMatchObject({ decision: { reason: "project_not_active" } });
    await db.pool.query(`UPDATE projects SET status='active',archived_at=NULL,deleted_at=now() WHERE id=$1`, [project]);
    await expect(assertWorkExecutes(db.pool, "automation", space, id)).rejects.toMatchObject({ decision: { reason: "project_not_active" } });
    // No such item: nothing to run on, so nothing runs.
    await expect(assertWorkExecutes(db.pool, "automation", space, randomUUID())).rejects.toMatchObject({ decision: { reason: "not_visible" } });
  });

  it("a late success whose start was never recorded clears no failure; two first failures at once keep one state; a failure racing a clearing success keeps its own alert", async () => {
    const id = await automation();
    const state = async () => (await db.pool.query(`SELECT code FROM work_failure_states WHERE space_id=$1 AND item_id=$2`, [space, id])).rows;
    const openAlerts = async () => (await db.pool.query(`SELECT payload_json->>'code' AS code FROM activity_records WHERE space_id=$1 AND payload_json->>'alert_kind'='work_failure'
      AND payload_json->>'work_id'=$2 AND status<>'archived'`, [space, id])).rows.map((row) => row.code as string);
    // A failure now; then a success that finished without a recorded start (its real start is unknown): the failure stays.
    await recordWorkFailure(db.pool, { ...runOf(id), code: "fresh_failure" });
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: `late:${randomUUID()}`, outcome: "wrote" });
    expect(await state()).toEqual([{ code: "fresh_failure" }]);
    expect(await openAlerts()).toContain("fresh_failure");
    // A recorded start after it proves the item works again: cleared with its alerts.
    const key = `run:${randomUUID()}`;
    await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: key });
    await workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: key, outcome: "no_match" });
    expect(await state()).toEqual([]);
    expect(await openAlerts()).toEqual([]);
    // Two first failures (no row to lock yet) and a code change at once: one state, with the last code's alert open only.
    await Promise.all([recordWorkFailure(db.pool, { ...runOf(id), code: "a_failure" }), recordWorkFailure(db.pool, { ...runOf(id), code: "b_failure" })]);
    const [after] = await state();
    expect(after).toBeDefined();
    expect(await openAlerts()).toEqual(expect.arrayContaining([after!.code]));
    expect((await openAlerts()).filter((code) => code !== after!.code)).toEqual([]);
    // A clearing success and a new failure at once: whichever commits last decides, and the open alert matches the state.
    for (let round = 0; round < 5; round += 1) {
      const k = `run:${randomUUID()}`;
      await workRunStarted(db.pool, { ...runOf(id), trigger: "scheduled", runKey: k });
      await Promise.all([workRunFinished(db.pool, { ...runOf(id), trigger: "scheduled", runKey: k, outcome: "wrote" }), recordWorkFailure(db.pool, { ...runOf(id), code: `race_${round}` })]);
      const now = await state();
      expect(await openAlerts(), JSON.stringify(now)).toEqual(now.length ? expect.arrayContaining([now[0]!.code]) : []);
      if (now.length) expect((await openAlerts()).every((code) => code === now[0]!.code)).toBe(true);
    }
  });

  describe("what the connection is decides how a record is kept, never a savepoint that fails", () => {
    const states = async (id: string) => (await db.pool.query<{ code: string }>(`SELECT code FROM work_failure_states WHERE item_id=$1`, [id])).rows.map((row) => row.code);
    const runs = async (id: string) => (await db.pool.query<{ run_key: string; outcome: string | null }>(`SELECT run_key,outcome FROM work_run_records WHERE item_id=$1 ORDER BY run_key`, [id])).rows;
    const failing = (client: { query: (sql: string) => Promise<unknown> }) => async () => { await client.query("SELECT 1/0"); };

    it("tells a pool, an idle client, an open, a failed transaction and a core port apart without sending SQL", async () => {
      expect(queryableState(db.pool)).toBe("pool");
      const client = await db.pool.connect();
      try {
        expect(queryableState(client)).toBe("idle_client");
        await client.query("BEGIN");
        const port = operationTransaction(client);
        expect([queryableState(client), queryableState(port.db)]).toEqual(["transaction", "transaction"]);
        await client.query("SELECT 1/0").catch(() => {});
        await vi.waitFor(() => expect(queryableState(client)).toBe("aborted"));
        expect([queryableState(client), queryableState(port.db)]).toEqual(["aborted", "aborted"]);
        // A step there is not started: what it does beside the database would be for nothing.
        for (const handle of [client, port.db]) {
          const step = vi.fn(async () => undefined), failed = vi.fn();
          await bestEffortStep(handle, "after_failure", step, failed);
          expect(step).not.toHaveBeenCalled();
          expect(failed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringContaining("already failed") }));
        }
        await client.query("ROLLBACK");
        expect(queryableState(client)).toBe("idle_client");
      } finally { client.release(); }
    });

    it("on a pool and on an idle client sends no savepoint outside a transaction, records once and still routes a failure", async () => {
      const client = await db.pool.connect();
      try {
        for (const [name, handle] of [["pool", db.pool], ["idle", client]] as const) {
          const id = await automation(), before = (await alerts()).length;
          const { outside } = await watchSavepoints(async () => {
            for (let again = 0; again < 2; again += 1) {
              await recordSafely(handle, () => workRunStarted(handle, { ...runOf(id), trigger: "scheduled", runKey: name }));
              await recordSafely(handle, () => workRunFinished(handle, { ...runOf(id), trigger: "scheduled", runKey: name, outcome: "failed", failureCode: "broken" }));
            }
            // A fault of the hook itself, and of the two other best-effort steps, stays theirs.
            await recordSafely(handle, failing(handle));
            const caught: unknown[] = [];
            await bestEffortStep(handle, "probe", failing(handle), (error) => caught.push(error));
            expect(caught).toHaveLength(1);
            await retainSafely(handle, async (tx) => { expect(queryableState(tx)).toBe("transaction"); await tx.query("SELECT 1/0"); });
          });
          expect(outside, name).toEqual([]);
          expect(await runs(id)).toEqual([{ run_key: name, outcome: "failed" }]);
          expect(await states(id)).toEqual(["broken"]);
          expect((await alerts()).length).toBeGreaterThan(before);
        }
        expect(queryableState(client)).toBe("idle_client");
      } finally { client.release(); }
    });

    it("inside a caller's transaction a failed record leaves its work whole, and its rollback takes the records with it", async () => {
      const id = await automation(), client = await db.pool.connect();
      try {
        const { outside, sent } = await watchSavepoints(async () => {
          await client.query("BEGIN");
          await client.query(`UPDATE automations SET name='kept' WHERE id=$1`, [id]);
          await recordSafely(client, failing(client));
          await workRunStarted(client, { ...runOf(id), trigger: "scheduled", runKey: "committed" });
          await recordWorkRunFinished(client, { ...runOf(id), configVersion: "v", trigger: "scheduled", runKey: "refused", outcome: "bogus" as never });
          await recordWorkFailure(client, { ...runOf(id), code: "inside" });
          expect(queryableState(client)).toBe("transaction");
          await client.query("COMMIT");
          await client.query("BEGIN");
          await workRunStarted(client, { ...runOf(id), trigger: "scheduled", runKey: "undone" });
          await recordWorkFailure(client, { ...runOf(id), code: "undone" });
          await client.query("ROLLBACK");
          // A transaction that already failed takes no record; the caller still ends it.
          await client.query("BEGIN");
          await client.query("SELECT 1/0").catch(() => {});
          await vi.waitFor(() => expect(queryableState(client)).toBe("aborted"));
          const attempted: string[] = [];
          await recordSafely(client, async () => { attempted.push("ran"); });
          await recordWorkFailure(client, { ...runOf(id), code: "aborted" });
          expect(attempted).toEqual([]);
          await client.query("ROLLBACK");
        });
        expect(outside).toEqual([]);
        expect(sent.length).toBeGreaterThan(0);
      } finally { client.release(); }
      expect((await db.pool.query(`SELECT name FROM automations WHERE id=$1`, [id])).rows[0].name).toBe("kept");
      expect(await runs(id)).toEqual([{ run_key: "committed", outcome: null }]);
      expect(await states(id)).toEqual(["inside"]);
    });
  });
});
