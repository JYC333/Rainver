import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AUTOMATION_FIRE_JOB } from "@rainver/protocol";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { PgAutomationRepository } from "../src/modules/automations/repository.js";
import { registerAutomationOwnedTargetHandlers } from "../src/modules/automations/targetHandlers.js";
import { operationRuntime } from "../src/modules/systemActions/operations/runtime.js";
import { sessionActor } from "../src/modules/systemActions/operations/actor.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { seedProjectMainlineRoom, seedServerRuntimeProfile, seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let space: string, owner: string, project: string, host: string;
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
const transport = () => new CliAgentToolTransport(config());
type Run = Awaited<ReturnType<typeof seedCalendarRun>>;
const call = async (run: Run, name: string, args: object, id: string = randomUUID()) =>
  await transport().call(run, { name, id, arguments: args }) as OperationToolResponse;
const data = (response: OperationToolResponse) => (response.body as { data: Record<string, any> }).data;
const fireJobs = async () => (await db.pool.query("SELECT payload_json FROM jobs WHERE job_type=$1", [AUTOMATION_FIRE_JOB])).rows;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "machines", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); host = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await db.pool.query(`INSERT INTO project_folders(id,space_id,project_id,created_by_user_id,name,status,kind,is_primary,protected,system_managed,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Code','active','code',true,false,false,now(),now())`, [randomUUID(), space, project, owner]);
});
afterEach(() => registerAutomationOwnedTargetHandlers());

/** The person's own private conversation of the Project (only they read it). */
async function privateRun(): Promise<Run> {
  const seeded = await seedCalendarRun(db.pool, { space, instructingUser: owner });
  await seedServerRuntimeProfile(db.pool, { space, agent: seeded.agent_id!, hostId: host });
  await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [seeded.session_id, project]);
  await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
  return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [seeded.id, project])).rows[0]!;
}
async function personalAutomation(agent: string): Promise<string> {
  return (await new PgAutomationRepository(db.pool).create({ spaceId: space, ownerUserId: owner, agentId: agent, name: "Mine",
    triggerType: "schedule", configJson: { target_type: "agent_run", prompt: "Private.", schedule: { kind: "interval", every_minutes: 30, anchor_at: new Date(Date.now() + 1_800_000).toISOString() } },
    preflightSnapshot: {} })).id;
}

describe("schedule control tools", () => {
  it("lets the person's own chat create, reschedule in place, pause, resume and run once an Automation", async () => {
    const run = await privateRun();
    const listed = (await transport().list(run)).map((tool) => tool.name).filter((name) => name.startsWith("schedule."));
    expect(listed.sort()).toEqual(["schedule.create_automation", "schedule.preview", "schedule.request_own", "schedule.request_status", "schedule.run_now", "schedule.set_status", "schedule.update"]);

    // A future anchor, so the preview starts at the anchor itself whatever day the suite runs.
    const anchor = Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000;
    const preview = await call(run, "schedule.preview", { schedule: { kind: "interval", every_minutes: 17, anchor_at: new Date(anchor).toISOString() }, count: 3 });
    expect(preview.httpStatus, JSON.stringify(preview.body)).toBe(200);
    expect(data(preview).upcoming).toEqual([0, 17, 34].map((minutes) => new Date(anchor + minutes * 60_000).toISOString()));
    expect(await db.pool.query("SELECT id FROM automations")).toMatchObject({ rows: [] });

    const key = randomUUID();
    const createArgs = { name: "Inbox digest", prompt: "Summarize what changed since the last run.",
      schedule: { kind: "calendar", times: ["08:15", "17:40"], timezone: "Asia/Shanghai" } };
    const created = await call(run, "schedule.create_automation", createArgs, key);
    expect(created.httpStatus, JSON.stringify(created.body)).toBe(201);
    const id = data(created).id as string;
    expect(data(created)).toMatchObject({ category: "automation", status: "active", schedule_description: "every day at 08:15, 17:40 (Asia/Shanghai)" });
    expect(data(created).upcoming).toHaveLength(5);
    expect(new Set((data(created).upcoming as string[]).map((t) => t.slice(11, 16)))).toEqual(new Set(["00:15", "09:40"]));
    // The same tool call replays its receipt and creates nothing more.
    expect(await call(run, "schedule.create_automation", createArgs, key)).toMatchObject({ body: { replayed: true } });
    expect((await db.pool.query("SELECT owner_user_id,agent_id,trigger_type FROM automations")).rows)
      .toEqual([{ owner_user_id: owner, agent_id: run.agent_id, trigger_type: "schedule" }]);

    const changed = await call(run, "schedule.update", { category: "automation", id, schedule: { kind: "interval", every_minutes: 17 } });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    const upcoming = data(changed).upcoming as string[];
    expect(Date.parse(upcoming[1]!) - Date.parse(upcoming[0]!)).toBe(17 * 60_000);
    expect(data(changed)).toMatchObject({ status: "active", next_run_at: upcoming[0] });
    const stored = (await new PgAutomationRepository(db.pool).get(space, id))!;
    expect(stored.config_json).toMatchObject({ target_type: "agent_run", prompt: createArgs.prompt, schedule: { kind: "interval", every_minutes: 17 } });
    expect((await db.pool.query("SELECT status FROM automation_credential_grants WHERE automation_id=$1", [id])).rows).toEqual([{ status: "active" }]);

    const once = await call(run, "schedule.run_now", { category: "automation", id });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(data(once).run_request).toMatchObject({ job_id: expect.any(String), status: "pending" });
    expect(data(once).next_run_at).toBe(upcoming[0]);
    expect((await fireJobs()).map((job) => job.payload_json.trigger_type)).toEqual(["manual"]);
    expect((await new PgAutomationRepository(db.pool).get(space, id))!.next_run_at).toBe(upcoming[0]);

    const paused = await call(run, "schedule.set_status", { category: "automation", id, status: "paused" });
    expect(data(paused)).toMatchObject({ status: "paused", next_run_at: null, upcoming: [] });
    const resumed = await call(run, "schedule.set_status", { category: "automation", id, status: "active" });
    expect(data(resumed)).toMatchObject({ status: "active" });
    expect(Date.parse(data(resumed).next_run_at)).toBeGreaterThan(Date.now());

    const status = await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["automation"] });
    expect(status.modelResult).toMatchObject({ ok: true, items: [{ id, state: "active", delivery: "scheduled",
      cadence: expect.stringMatching(/^agent_run: every 17 minute\(s\) starting /), next_run_at: data(resumed).next_run_at }] });
  });

  it("refuses unattended Runs, unknown ids and kinds without a clock, with their reason and no change", async () => {
    const run = await privateRun();
    const created = data(await call(run, "schedule.create_automation", { name: "Check", prompt: "Check.", schedule: { kind: "interval", every_minutes: 60 } }));
    const before = (await new PgAutomationRepository(db.pool).get(space, created.id))!;
    // A scheduled or Automation Run can never change a schedule (no self-escalation from a timer).
    const automated = (await db.pool.query<Run>("UPDATE runs SET trigger_origin='automation' WHERE id=$1 RETURNING *", [run.id])).rows[0]!;
    expect((await call(automated, "schedule.update", { category: "automation", id: created.id, schedule: { kind: "interval", every_minutes: 5 } })).httpStatus).toBe(404);
    await db.pool.query("UPDATE runs SET trigger_origin='manual' WHERE id=$1", [run.id]);
    const unknown = await call(run, "schedule.update", { category: "automation", id: randomUUID(), schedule: { kind: "interval", every_minutes: 5 } });
    expect(unknown).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
    const monitor = await call(run, "schedule.update", { category: "gmail_monitor", id: randomUUID(), schedule: { kind: "interval", every_minutes: 5 } });
    expect(monitor).toMatchObject({ httpStatus: 422, body: { error: { message: expect.stringMatching(/event-triggered/) } } });
    const past = await call(run, "schedule.update", { category: "automation", id: created.id, schedule: { kind: "once", at: "2020-01-01T00:00:00Z" } });
    expect(past).toMatchObject({ httpStatus: 422, body: { error: { message: expect.stringMatching(/already passed/) } } });
    expect((await new PgAutomationRepository(db.pool).get(space, created.id))!.config_json).toEqual(before.config_json);
  });

  it("addresses only that Project's Automations where others read, and never a personal one", async () => {
    const own = await privateRun();
    const personal = { id: await personalAutomation(own.agent_id!) };
    const roomId = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE project_id=$1 AND is_mainline", [project])).rows[0]?.id
      ?? (await seedProjectMainlineRoom(db.pool, { space, project, owner })).roomId;
    const room = await seedCalendarRun(db.pool, { space, instructingUser: owner, room: { id: roomId, project } });
    await seedServerRuntimeProfile(db.pool, { space, agent: room.agent_id!, hostId: host });
    const hidden = await call(room, "schedule.set_status", { category: "automation", id: personal.id, status: "paused" });
    expect(hidden).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
    expect((await call(room, "schedule.create_automation", { name: "x", prompt: "x", schedule: null, in_project: false })))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_private_here" } } } });
    expect((await call(room, "schedule.update", { category: "daily_capture_report", id: randomUUID(), schedule: { kind: "interval", every_minutes: 5 } })))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_private_here" } } } });
    const shared = await call(room, "schedule.create_automation", { name: "Project check", prompt: "Check the Project.", schedule: { kind: "calendar", times: ["09:00"], timezone: "UTC", weekdays: [1, 2, 3, 4, 5] } });
    expect(shared.httpStatus, JSON.stringify(shared.body)).toBe(201);
    expect((await new PgAutomationRepository(db.pool).get(space, data(shared).id))!.project_id).toBe(project);
    const moved = await call(room, "schedule.update", { category: "automation", id: data(shared).id, schedule: { kind: "once", at: new Date(Date.now() + 86_400_000).toISOString() } });
    expect(data(moved)).toMatchObject({ status: "active", upcoming: [expect.any(String)] });
    expect((await new PgAutomationRepository(db.pool).get(space, personal.id))!.status).toBe("active");
  });

  it("reschedules, pauses, resumes and runs once the person's Source processing rule through the Source rule's own checks", async () => {
    const run = await privateRun();
    const connection = randomUUID(), channel = randomUUID();
    await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection, channel, space, owner, now: new Date().toISOString() });
    const made = await (await operationRuntime(config())).execute("source.processing.rule.create",
      { source_channel_id: channel, rule: { name: "Nightly triage", trigger_type: "schedule", trigger_config_json: { cron: "0 9 * * *", timezone: "UTC" } } },
      sessionActor({ spaceId: space, userId: owner }), randomUUID(), randomUUID());
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const id = (made.body as { data: { id: string } }).data.id;
    const ruleRow = async () => (await db.pool.query("SELECT status,trigger_type,trigger_config_json,cursor_json FROM source_post_processing_rules WHERE id=$1", [id])).rows[0];
    const task = async () => (await db.pool.query("SELECT status,next_run_at FROM scheduler_tasks WHERE task_type='source_post_processing_rule' AND task_key=$1", [id])).rows[0];

    // A legacy cron rule reads as its description and changes in place to several times on chosen weekdays.
    const changed = await call(run, "schedule.update", { category: "source_processing_rule", id,
      schedule: { kind: "calendar", times: ["07:30", "19:05"], weekdays: [1, 3, 5], timezone: "Europe/Berlin" } });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed)).toMatchObject({ category: "source_processing_rule", status: "active", schedule_description: "on Mon, Wed, Fri at 07:30, 19:05 (Europe/Berlin)" });
    // The rule's other trigger settings stay; only the time rule (and the legacy cron) is replaced.
    expect((await ruleRow()).trigger_config_json).toEqual({ timezone: "Europe/Berlin", min_new_items: 1, cooldown_seconds: 900, skip_when_no_new_items: true,
      schedule: { kind: "calendar", times: ["07:30", "19:05"], weekdays: [1, 3, 5], timezone: "Europe/Berlin" } });
    expect((await task()).next_run_at.toISOString()).toBe(data(changed).next_run_at);
    expect(data(changed).upcoming[0]).toBe(data(changed).next_run_at);

    const once = await call(run, "schedule.run_now", { category: "source_processing_rule", id });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(data(once).run_request).toMatchObject({ job_id: expect.any(String), status: "pending" });
    expect((await db.pool.query("SELECT payload_json FROM jobs WHERE job_type='source_post_processing_event'")).rows)
      .toEqual([{ payload_json: expect.objectContaining({ phase: "manual_dispatch", rule_id: id, mode: "run" }) }]);
    expect((await task()).next_run_at.toISOString()).toBe(data(changed).next_run_at);

    expect(data(await call(run, "schedule.set_status", { category: "source_processing_rule", id, status: "paused" })))
      .toMatchObject({ status: "paused", next_run_at: null, upcoming: [] });
    expect(await task()).toMatchObject({ status: "paused", next_run_at: null });
    const resumed = data(await call(run, "schedule.set_status", { category: "source_processing_rule", id, status: "active" }));
    expect(resumed).toMatchObject({ status: "active", next_run_at: data(changed).next_run_at });

    const status = await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["source_processing_rule"] });
    expect(status.modelResult).toMatchObject({ ok: true, items: [{ id, cadence: "on Mon, Wed, Fri at 07:30, 19:05 (Europe/Berlin)", next_run_at: resumed.next_run_at }] });

    // Another person's rule, and an invalid rule, change nothing.
    const stranger = await call(run, "schedule.update", { category: "source_processing_rule", id: randomUUID(), schedule: { kind: "interval", every_minutes: 5 } });
    expect(stranger).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
    const invalid = await call(run, "schedule.update", { category: "source_processing_rule", id, schedule: { kind: "calendar", times: ["25:00"], timezone: "UTC" } });
    expect(invalid.httpStatus).toBe(422);
    expect((await ruleRow()).trigger_config_json.schedule.times).toEqual(["07:30", "19:05"]);
  });

  it("replays a tool call that already ran from its receipt after a pause or a passed one-time slot, without running it again, while the item is still addressable", async () => {
    const run = await privateRun();
    const connection = randomUUID(), channel = randomUUID();
    await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection, channel, space, owner, now: new Date().toISOString() });
    const made = await (await operationRuntime(config())).execute("source.processing.rule.create",
      { source_channel_id: channel, rule: { name: "Nightly triage", trigger_type: "schedule", trigger_config_json: { cron: "0 9 * * *", timezone: "UTC" } } },
      sessionActor({ spaceId: space, userId: owner }), randomUUID(), randomUUID());
    expect(made.http_status, JSON.stringify(made.body)).toBe(201);
    const id = (made.body as { data: { id: string } }).data.id;
    const dispatches = async () => (await db.pool.query("SELECT id FROM jobs WHERE job_type='source_post_processing_event'")).rows.length;

    // Run once now, then pause: the same call again is its stored answer, not a refusal and not a second run.
    const runKey = randomUUID();
    const once = await call(run, "schedule.run_now", { category: "source_processing_rule", id }, runKey);
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(await dispatches()).toBe(1);
    expect(data(await call(run, "schedule.set_status", { category: "source_processing_rule", id, status: "paused" }))).toMatchObject({ status: "paused" });
    const replayed = await call(run, "schedule.run_now", { category: "source_processing_rule", id }, runKey);
    expect(replayed, JSON.stringify(replayed.body)).toMatchObject({ httpStatus: 200, body: { replayed: true, data: { run_request: data(once).run_request } } });
    expect(await dispatches()).toBe(1);
    // A new request is still checked now: a paused rule does not run.
    expect(await call(run, "schedule.run_now", { category: "source_processing_rule", id }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_paused" } } } });

    // A one-time slot that has since passed does not refuse the call that set it.
    const at = new Date(Math.ceil(Date.now() / 1000) * 1000 + 2000).toISOString();
    const onceKey = randomUUID();
    const single = await call(run, "schedule.update", { category: "source_processing_rule", id, schedule: { kind: "once", at } }, onceKey);
    expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, Date.parse(at) - Date.now() + 200));
    expect(await call(run, "schedule.update", { category: "source_processing_rule", id, schedule: { kind: "once", at } }, onceKey))
      .toMatchObject({ httpStatus: 200, body: { replayed: true } });
    expect((await call(run, "schedule.update", { category: "source_processing_rule", id, schedule: { kind: "once", at } })).httpStatus).toBe(422);

    // Live authority still decides a replay: a rule this turn can no longer address is not answered.
    await db.pool.query("UPDATE source_post_processing_rules SET status='archived' WHERE id=$1", [id]);
    expect(await call(run, "schedule.run_now", { category: "source_processing_rule", id }, runKey))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
  });

  it("triggers the capture report on any recurring rule, reporting each unreported complete local day once; a daily time, pause, resume and run once", async () => {
    const run = await privateRun();
    const { PgDailyReportSettingsRepository } = await import("../src/modules/dailyReports/repository.js");
    const { scanDailyReportsAndEnqueue } = await import("../src/modules/dailyReports/scheduler.js");
    const setting = await new PgDailyReportSettingsRepository(db.pool).update(space, owner, { enabled: true, local_time: "09:00", timezone: "UTC" });
    // Any gap (no floor of our own: the data stays whole local days) and a single later trigger are accepted.
    const every17 = await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: { kind: "interval", every_minutes: 17 } });
    expect(every17.httpStatus, JSON.stringify(every17.body)).toBe(200);
    const [first17, second17] = data(every17).upcoming as string[];
    expect(Date.parse(second17!) - Date.parse(first17!)).toBe(17 * 60_000);
    expect(new Date((await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!.next_run_at!).toISOString()).toBe(first17);
    const later = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * 3_600_000).toISOString();
    const single = await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: { kind: "once", at: later } });
    expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
    expect(data(single).upcoming).toEqual([later]);
    expect((await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: { kind: "once", at: "2020-01-01T00:00:00Z" } })).httpStatus).toBe(422);
    const MONDAYS = { kind: "calendar", times: ["09:00"], weekdays: [1], timezone: "Europe/Berlin" };
    const weekly = await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: MONDAYS });
    expect(weekly.httpStatus, JSON.stringify(weekly.body)).toBe(200);
    expect(data(weekly)).toMatchObject({ status: "active", schedule_description: expect.stringMatching(/^on Mon at 09:00 \(Europe\/Berlin\); each trigger reports every complete local day not yet reported/) });
    const ruled = (await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!;
    expect(ruled).toMatchObject({ schedule: MONDAYS, timezone: "Europe/Berlin", local_time: "09:00" });
    expect(new Date(ruled.next_run_at!).toISOString()).toBe(data(weekly).upcoming[0]);
    // An interval given without a zone keeps the report's zone (its local days stay Berlin's).
    expect((await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: { kind: "interval", every_minutes: 90 } })).httpStatus).toBe(200);
    expect((await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!).toMatchObject({ timezone: "Europe/Berlin", schedule: { kind: "interval", timezone: "Europe/Berlin" } });
    expect((await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: MONDAYS })).httpStatus).toBe(200);
    const status = (await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["daily_capture_report"] } as never)).modelResult as any;
    expect(status.items[0].cadence).toMatch(/^triggered on Mon at 09:00 \(Europe\/Berlin\); reports each complete local day not yet reported/);
    // The trigger comes due with three days unreported: one report per day, oldest first; the same trigger again adds nothing.
    const reportJobs = async () => (await db.pool.query(`SELECT payload_json->'snapshot'->>'localDate' AS day FROM jobs WHERE job_type='daily_capture_report' ORDER BY 1`)).rows.map((r) => r.day);
    const { addLocalDays, localDateNow } = await import("../src/modules/scheduler/localDay.js");
    const day = (back: number) => { const [y, m, d] = localDateNow("Europe/Berlin").split("-").map(Number) as [number, number, number];
      const p = addLocalDays({ year: y, month: m, day: d, hour: 0, minute: 0 }, -back); return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`; };
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute',state_json=state_json||jsonb_build_object('last_report_date',$1::text) WHERE task_type='daily_capture_report'`, [day(4)]);
    expect(await scanDailyReportsAndEnqueue(config())).toBe(1);
    expect(await reportJobs()).toEqual([day(3), day(2), day(1)]);
    const advanced = (await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!;
    expect(new Date(advanced.next_run_at!).getTime()).toBeGreaterThan(Date.now());
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute' WHERE task_type='daily_capture_report'`);
    await scanDailyReportsAndEnqueue(config());
    expect(await reportJobs()).toEqual([day(3), day(2), day(1)]);
    // A trigger after every complete day is reported (a frequent rule between midnights) requests nothing and advances.
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 minute',state_json=state_json||jsonb_build_object('last_report_date',$1::text) WHERE task_type='daily_capture_report'`, [day(1)]);
    expect(await scanDailyReportsAndEnqueue(config())).toBe(0);
    expect(await reportJobs()).toEqual([day(3), day(2), day(1)]);
    const skipped = (await db.pool.query(`SELECT next_run_at,state_json FROM scheduler_tasks WHERE task_type='daily_capture_report'`)).rows[0];
    expect(skipped.state_json.last_slot_outcome).toEqual({ status: "skipped" });
    expect(new Date(skipped.next_run_at).getTime()).toBeGreaterThan(Date.now());
    // (Those reports were for the rule's settings; the rest of this case starts without them.)
    await db.pool.query(`DELETE FROM jobs WHERE job_type='daily_capture_report'`);
    const moved = await call(run, "schedule.update", { category: "daily_capture_report", id: setting.id, schedule: { kind: "calendar", times: ["06:45"], timezone: "Asia/Tokyo" } });
    expect(moved.httpStatus, JSON.stringify(moved.body)).toBe(200);
    expect(data(moved)).toMatchObject({ status: "active", schedule_description: "every day at 06:45 (Asia/Tokyo); each run reports the previous complete local day, one report per day" });
    const stored = (await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!;
    expect(stored).toMatchObject({ local_time: "06:45", timezone: "Asia/Tokyo", enabled: true, schedule: null });
    expect(new Date(stored.next_run_at!).toISOString()).toBe(data(moved).upcoming[0]);
    expect(new Date(stored.next_run_at!).getUTCHours() * 60 + new Date(stored.next_run_at!).getUTCMinutes()).toBe(21 * 60 + 45);
    expect(data(await call(run, "schedule.set_status", { category: "daily_capture_report", id: setting.id, status: "paused" }))).toMatchObject({ status: "paused", next_run_at: null });
    expect((await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!.enabled).toBe(false);
    expect(data(await call(run, "schedule.set_status", { category: "daily_capture_report", id: setting.id, status: "active" }))).toMatchObject({ status: "active" });
    const once = await call(run, "schedule.run_now", { category: "daily_capture_report", id: setting.id });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(data(once).run_request).toMatchObject({ status: expect.stringMatching(/queued|running|completed/) });
    expect((await new PgDailyReportSettingsRepository(db.pool).get(space, owner))!.local_time).toBe("06:45");
  });
});

describe("schedule control of Source collection and Following topics", () => {
  it("collects a Source on any recurring rule with any gap, scans once without moving it, pauses and resumes", async () => {
    const run = await privateRun();
    const connection = randomUUID(), channel = randomUUID();
    await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection, channel, space, owner, now: new Date().toISOString() });
    // The Channel's collection time lives on its channel topic's tick in the one collection scheduler.
    const tick = "task_type='source_goal_tick' AND task_key=(SELECT id FROM source_goals WHERE legacy_channel_id=$1)";
    const task = async () => (await db.pool.query(`SELECT status,next_run_at FROM scheduler_tasks WHERE ${tick}`, [channel])).rows[0];
    const jobs = async () => (await db.pool.query("SELECT id,status,metadata_json->>'created_by' AS created_by FROM extraction_jobs WHERE metadata_json->>'source_channel_id'=$1 ORDER BY created_at", [channel])).rows;

    // Every 17 minutes is collected every 17 minutes (no floor of our own; provider quotas apply when a scan runs).
    const every17 = await call(run, "schedule.update", { category: "source_channel", id: channel, schedule: { kind: "interval", every_minutes: 17 } });
    expect(every17.httpStatus, JSON.stringify(every17.body)).toBe(200);
    expect((await db.pool.query("SELECT fetch_frequency,schedule_rule_json FROM source_channels WHERE id=$1", [channel])).rows[0])
      .toMatchObject({ fetch_frequency: "hourly", schedule_rule_json: { frequency: "hourly", schedule: { kind: "interval", every_minutes: 17 } } });
    const [first17, second17] = data(every17).upcoming as string[];
    expect(Date.parse(second17!) - Date.parse(first17!)).toBe(17 * 60_000);
    expect((await task()).next_run_at.toISOString()).toBe(first17);
    // A rule may end: its slots stop there.
    const endsAt = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 86_400_000).toISOString();
    const ending = await call(run, "schedule.update", { category: "source_channel", id: channel, schedule: { kind: "interval", every_minutes: 17, ends_at: endsAt } });
    expect(ending.httpStatus, JSON.stringify(ending.body)).toBe(200);
    expect(data(ending).explanation).toMatch(/After its last collection nothing more is due/);
    expect((await db.pool.query("SELECT schedule_rule_json FROM source_channels WHERE id=$1", [channel])).rows[0].schedule_rule_json.schedule).toMatchObject({ ends_at: endsAt });
    const rule = { kind: "calendar", times: ["06:15", "18:45"], timezone: "America/New_York" };
    const changed = await call(run, "schedule.update", { category: "source_channel", id: channel, schedule: rule });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed)).toMatchObject({ category: "source_channel", status: "active", schedule_description: "every day at 06:15, 18:45 (America/New_York)" });
    expect((await db.pool.query("SELECT fetch_frequency,schedule_rule_json FROM source_channels WHERE id=$1", [channel])).rows[0])
      .toEqual({ fetch_frequency: "hourly", schedule_rule_json: { frequency: "hourly", schedule: rule } });
    const next = data(changed).upcoming[0] as string;
    expect((await task())).toMatchObject({ status: "active" });
    expect((await task()).next_run_at.toISOString()).toBe(next);

    const once = await call(run, "schedule.run_now", { category: "source_channel", id: channel });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(await jobs()).toEqual([expect.objectContaining({ status: "pending", created_by: "manual_scan" })]);
    expect((await task()).next_run_at.toISOString()).toBe(next);

    expect(data(await call(run, "schedule.set_status", { category: "source_channel", id: channel, status: "paused" }))).toMatchObject({ status: "paused", next_run_at: null });
    expect(await task()).toMatchObject({ status: "paused", next_run_at: null });
    expect(data(await call(run, "schedule.set_status", { category: "source_channel", id: channel, status: "active" }))).toMatchObject({ status: "active", next_run_at: next });

    // At its time the one collection scheduler scans it and its next slot comes from the rule again.
    const { enqueueDueSourceGoals } = await import("../src/modules/sources/goals/worker.js");
    const collect = () => enqueueDueSourceGoals(db.pool, config());
    await db.pool.query("UPDATE extraction_jobs SET status='succeeded',completed_at=now() WHERE metadata_json->>'source_channel_id'=$1", [channel]);
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 second' WHERE ${tick}`, [channel]);
    await collect();
    expect((await jobs()).map((job) => job.created_by)).toEqual(["manual_scan", "source_goal_schedule"]);
    expect((await task()).next_run_at.toISOString()).toBe(next);

    const status = await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["source_channel"] });
    expect(status.modelResult).toMatchObject({ ok: true, items: [{ id: channel, cadence: "every day at 06:15, 18:45 (America/New_York)" }] });

    // One collection at a later time (not a scan now): a scan now leaves it, the heartbeat collects it at its time, and
    // then nothing is due — never back to the label's interval, also after a pause and resume.
    await db.pool.query("UPDATE extraction_jobs SET status='succeeded',completed_at=now() WHERE metadata_json->>'source_channel_id'=$1", [channel]);
    const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 2 * 3_600_000).toISOString();
    const single = await call(run, "schedule.update", { category: "source_channel", id: channel, schedule: { kind: "once", at } });
    expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
    expect(data(single)).toMatchObject({ next_run_at: at, upcoming: [at] });
    expect((await task()).next_run_at.toISOString()).toBe(at);
    expect(data(await call(run, "schedule.run_now", { category: "source_channel", id: channel })).next_run_at).toBe(at);
    await db.pool.query("UPDATE extraction_jobs SET status='succeeded',completed_at=now() WHERE metadata_json->>'source_channel_id'=$1", [channel]);
    expect((await task()).next_run_at.toISOString()).toBe(at);
    // Its one slot passes: the scheduler collects it once and nothing more is due.
    await db.pool.query("UPDATE source_channels SET schedule_rule_json=jsonb_set(schedule_rule_json,'{schedule,at}',to_jsonb($2::text)) WHERE id=$1", [channel, new Date(Date.now() - 1_000).toISOString()]);
    await db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now()-interval '1 second' WHERE ${tick}`, [channel]);
    await collect();
    expect((await jobs()).filter((job) => job.created_by === "source_goal_schedule")).toHaveLength(2);
    expect(await task()).toMatchObject({ status: "active", next_run_at: null });
    await db.pool.query("UPDATE extraction_jobs SET status='succeeded',completed_at=now() WHERE metadata_json->>'source_channel_id'=$1", [channel]);
    await collect();
    expect((await jobs()).filter((job) => job.created_by === "source_goal_schedule")).toHaveLength(2);
    const done = (await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["source_channel"] })).modelResult as any;
    expect(done.items[0]).toMatchObject({ next_run_at: null, next_step: expect.stringMatching(/no slot left/) });
    // Its time passed while paused: resuming collects nothing late.
    await db.pool.query("UPDATE source_channels SET schedule_rule_json=jsonb_set(schedule_rule_json,'{schedule,at}',to_jsonb($2::text)) WHERE id=$1", [channel, new Date(Date.now() - 60_000).toISOString()]);
    const pausing = await call(run, "schedule.set_status", { category: "source_channel", id: channel, status: "paused" }); expect(pausing.httpStatus, JSON.stringify(pausing.body)).toBe(200);
    expect(data(await call(run, "schedule.set_status", { category: "source_channel", id: channel, status: "active" }))).toMatchObject({ status: "active", next_run_at: null });
  });

  it("takes a calendar rule and slower or restored rates within a Following topic's approved limit, refuses a faster rate, pauses, resumes and relays its check refusal", async () => {
    const run = await privateRun();
    const goal = randomUUID(), version = randomUUID();
    const budget = { requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 3600 };
    await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,project_id,intent_json,budget_json,follow_json,status,current_version_id,active_version_id,created_at,updated_at)
      VALUES ($1,$2,$3,NULL,'{"title":"Robotics"}'::jsonb,$4::jsonb,$5::jsonb,'running',NULL,NULL,now(),now())`, [goal, space, owner, JSON.stringify(budget), JSON.stringify({
      confirmed_at: new Date().toISOString(), confirmed_by_user_id: owner, idempotency_key: "first", version_id: version, interval_seconds: 3600,
      requests_per_run: 8, items_per_source: 20, activated_version_id: version, reused_preview_id: null, last_error: null })]);
    await db.pool.query(`INSERT INTO source_goal_versions (id,space_id,goal_id,revision,plan_json,created_by_user_id,created_at) VALUES ($1,$2,$3,1,$5::jsonb,$4,now())`, [version, space, goal, owner, JSON.stringify({ title: "Robotics", summary: "Robotics papers.", limitations: [],
      sources: [{ source_connection_id: randomUUID(), source_channel_id: randomUUID(), reason: "Papers", implementation: { kind: "connector" }, supports_history: false }] })]);
    await db.pool.query("UPDATE source_goals SET current_version_id=$2,active_version_id=$2 WHERE id=$1", [goal, version]);
    await db.pool.query(`INSERT INTO scheduler_tasks (id,task_type,task_key,scope_type,scope_id,space_id,user_id,status,next_run_at,last_run_at,state_json,metadata_json,created_at,updated_at)
      VALUES ($1,'source_goal_tick',$2,'space_user',$3,$3,$4,'active',now()+interval '1 hour',now(),'{}','{}',now(),now())`, [randomUUID(), goal, space, owner]);
    const row = async () => (await db.pool.query("SELECT g.status,g.budget_json->>'interval_seconds' AS interval,t.status AS task_status,t.next_run_at,t.last_run_at FROM source_goals g JOIN scheduler_tasks t ON t.task_key=g.id WHERE g.id=$1", [goal])).rows[0];

    const wallClock = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "calendar", times: ["09:00"], timezone: "UTC" } });
    expect(wallClock.httpStatus, JSON.stringify(wallClock.body)).toBe(200);
    expect(data(wallClock).schedule_description).toMatch(/09:00.*at least 1 h apart/);
    const slower = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 180 } });
    expect(slower.httpStatus, JSON.stringify(slower.body)).toBe(200);
    expect(data(slower)).toMatchObject({ status: "active", schedule_description: "about every 3 h after each collection" });
    const slowed = await row();
    expect(slowed.interval).toBe("10800");
    expect(slowed.next_run_at.getTime()).toBe(slowed.last_run_at.getTime() + 10_800_000);
    // Slowing down is not a new ceiling: the approved hourly rate comes back without a confirmation.
    const restored = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 60 } });
    expect(restored.httpStatus, JSON.stringify(restored.body)).toBe(200);
    const current = await row();
    expect(current.interval).toBe("3600");
    // Faster than the limit the owner approved: only their follow confirmation raises it.
    const faster = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 30 } });
    expect(faster).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_budget_confirmation_required" } } } });
    expect((await row()).interval).toBe("3600");

    // The goal's own check: without a ready Source binding it is refused with the goal's reason, and nothing moves.
    const check = await call(run, "schedule.run_now", { category: "source_goal", id: goal });
    expect(check).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "source_cooldown" } } } });
    expect((await row()).next_run_at).toEqual(current.next_run_at);

    expect(data(await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" }))).toMatchObject({ status: "paused", next_run_at: null });
    expect(await row()).toMatchObject({ status: "paused", task_status: "paused", next_run_at: null });
    const resumed = await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "active" });
    expect(resumed.httpStatus, JSON.stringify(resumed.body)).toBe(200);
    expect(await row()).toMatchObject({ status: "running", task_status: "active" });

    // Someone else's topic is not addressable.
    const stranger = await call(run, "schedule.set_status", { category: "source_goal", id: randomUUID(), status: "paused" });
    expect(stranger).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
  });
});

describe("Workflow Automations and the person's own items where others read", () => {
  const WORKFLOW = {
    schema_version: "workflow_definition.v1", workflow_id: "workflow.weekly-review", name: "Weekly review", description: "Review the week.",
    input_schema_json: { type: "object" }, output_artifact_types: [],
    nodes: [{ id: "step_one", title: "Step one", depends_on: [], capability_id: "research.search", prompt_asset_key: null, agent_id: null, runtime_profile_id: null,
      verification_recipe_refs: [], approval_checkpoint: { required: false, proposal_type: null },
      contract_json: { risk_level: "low", max_attempts: 1, required_outputs_json: [{ type: "output_schema", schema: { type: "object" } }] },
      metadata_json: { runtime_delegation_allowed: false } }],
    metadata_json: { budget_cap: 1, primary_objective: "Review the week.", scope_json: { inputs: ["query"] } },
  };
  /** An approved Workflow template: the Space's own, or another person's personal one. */
  async function workflow(key: string, name: string, scope: { type: "system" } | { type: "user"; id: string }): Promise<string> {
    const asset = randomUUID(), version = randomUUID();
    await db.pool.query(`INSERT INTO evolvable_assets (id,space_id,asset_type,asset_key,display_name,description,owner_scope_type,owner_scope_id,status,metadata_json,created_at,updated_at)
      VALUES ($1,$2,'workflow_template',$3,$4::varchar,$4::text,$5,$6,'active','{}'::jsonb,now(),now())`, [asset, scope.type === "system" ? null : space, key, name, scope.type, scope.type === "user" ? scope.id : null]);
    await db.pool.query(`INSERT INTO evolvable_asset_versions (id,asset_id,space_id,scope_type,scope_id,version,status,source,content_hash,content_json,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,1,'approved','built_in',$6,$7::jsonb,now(),now())`,
      [version, asset, scope.type === "system" ? null : space, scope.type === "system" ? "system" : "space", scope.type === "system" ? null : space, key, JSON.stringify({ ...WORKFLOW, workflow_id: key, name })]);
    if (scope.type === "system") await db.pool.query(`UPDATE evolvable_assets SET current_system_version_id=$2 WHERE id=$1`, [asset, version]);
    return version;
  }

  it("creates a scheduled Workflow Automation the person may use, by its name or key, with its approved version pinned", async () => {
    const run = await privateRun();
    const version = await workflow("workflow.weekly-review", "Weekly review", { type: "system" });
    const other = randomUUID();
    await seedSpaceMember(db.pool, { space, user: other });
    await workflow("workflow.someone-else", "Someone else's review", { type: "user", id: other });
    const schedule = { kind: "calendar", times: ["07:30"], weekdays: [1], timezone: "Europe/Berlin" };
    const both = await call(run, "schedule.create_automation", { name: "x", prompt: "x", workflow: { asset_key: "Weekly review" }, schedule });
    expect(both).toMatchObject({ httpStatus: 422, body: { error: { metadata: { code: "schedule_target_required" } } } });
    // Another person's personal Workflow is not theirs to run, and it is not named back.
    const foreign = await call(run, "schedule.create_automation", { name: "x", workflow: { asset_key: "workflow.someone-else" }, schedule });
    expect(foreign).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_workflow_not_found" } } } });
    expect(JSON.stringify(foreign.body)).toContain("Weekly review (key workflow.weekly-review)");
    expect(JSON.stringify(foreign.body)).not.toContain("someone-else");

    const created = await call(run, "schedule.create_automation", { name: "Monday review", workflow: { asset_key: "weekly review", input: { query: "this week" } }, schedule });
    expect(created.httpStatus, JSON.stringify(created.body)).toBe(201);
    expect(data(created)).toMatchObject({ category: "automation", status: "active", schedule_description: "on Mon at 07:30 (Europe/Berlin)" });
    const stored = (await new PgAutomationRepository(db.pool).get(space, data(created).id))!;
    expect(stored).toMatchObject({ owner_user_id: owner, project_id: project, trigger_type: "schedule" });
    expect(stored.config_json).toMatchObject({ target_type: "workflow", workflow_asset_key: "workflow.weekly-review", workflow_resolution: "pin",
      workflow_version_id: version, input_json: { query: "this week" }, schedule });
    // The same tool run once now: one manual fire, the next slot unchanged.
    const once = await call(run, "schedule.run_now", { category: "automation", id: stored.id });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect((await fireJobs()).map((job) => job.payload_json.trigger_type)).toEqual(["manual"]);
  });

  it("drafts a request for the person's own item where others read; only they choose and accept it, the Agent learns only its state", async () => {
    const own = await privateRun();
    const personal = await personalAutomation(own.agent_id!);
    const before = (await new PgAutomationRepository(db.pool).get(space, personal))!;
    const roomId = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE project_id=$1 AND is_mainline", [project])).rows[0]?.id
      ?? (await seedProjectMainlineRoom(db.pool, { space, project, owner })).roomId;
    const room = await seedCalendarRun(db.pool, { space, instructingUser: owner, room: { id: roomId, project } });
    await seedServerRuntimeProfile(db.pool, { space, agent: room.agent_id!, hostId: host });
    expect((await transport().list(room)).map((tool) => tool.name)).toEqual(expect.arrayContaining(["schedule.request_own", "schedule.request_status"]));

    // A private conversation needs no request; a malformed one and a kind with no clock are refused with their reason.
    expect(await call(own, "schedule.request_own", { action: "run_now", request_text: "Run it" }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_request_not_needed" } } } });
    expect(await call(room, "schedule.request_own", { action: "update", request_text: "Every 45 minutes" }))
      .toMatchObject({ httpStatus: 422, body: { error: { metadata: { code: "schedule_request_invalid" } } } });
    expect(await call(room, "schedule.request_own", { action: "update", kind: "gmail_monitor", schedule: { kind: "interval", every_minutes: 45 }, request_text: "x" }))
      .toMatchObject({ httpStatus: 422, body: { error: { metadata: { code: "schedule_not_supported" } } } });

    const key = randomUUID();
    const args = { action: "update", kind: "automation", schedule: { kind: "interval", every_minutes: 45 }, request_text: "Check my inbox every 45 minutes" };
    const asked = await call(room, "schedule.request_own", args, key);
    expect(asked.httpStatus, JSON.stringify(asked.body)).toBe(200);
    const requestId = data(asked).request_id as string;
    expect(data(asked)).toMatchObject({ state: "pending", schedule_description: expect.stringMatching(/^every 45 minute/) });
    // Nothing the shared model sees names the item, and nothing changed yet.
    for (const leak of [personal, "Mine", "Private."]) expect(JSON.stringify(asked.body)).not.toContain(leak);
    expect((await new PgAutomationRepository(db.pool).get(space, personal))!.config_json).toEqual(before.config_json);
    // The same tool call answers with the same request.
    expect(data(await call(room, "schedule.request_own", args, key)).request_id).toBe(requestId);
    expect((await db.pool.query("SELECT count(*)::int AS n FROM proposals WHERE proposal_type='schedule_request'")).rows[0].n).toBe(1);

    // The card under the reply is the person's alone.
    const { loadProjectChatActionPreviews, sharedActionPreviews, actionPreviewsForViewer } = await import("../src/modules/agents/projectChatActionPreviews.js");
    const previews = await loadProjectChatActionPreviews(db.pool, space, room.id);
    const card = previews.find((preview) => preview.proposal_id === requestId);
    expect(card).toMatchObject({ status: "proposed", proposal_type: "schedule_request", decidable_by_user_id: owner, summary: expect.stringContaining("Check my inbox every 45 minutes") });
    expect(sharedActionPreviews(previews).some((preview) => preview.proposal_id === requestId)).toBe(false);
    // Any other reader of the conversation is shown no card.
    const peer = randomUUID();
    expect(actionPreviewsForViewer(previews, peer).some((preview) => preview.proposal_id === requestId)).toBe(false);
    const pending = await call(room, "schedule.request_status", { request_id: requestId });
    expect(pending.body, JSON.stringify(pending.body)).toMatchObject({ data: { state: "pending" } });

    const { buildModuleServer } = await import("./support/moduleServer.js");
    const { systemActionsModule } = await import("../src/modules/systemActions/index.js");
    const { proposalsModule } = await import("../src/modules/proposals/index.js");
    const { policyModule } = await import("../src/modules/policy/index.js");
    const { runsModule } = await import("../src/modules/runs/routeModule.js");
    const { __setAuthIdentityForTests } = await import("../src/modules/auth/identity.js");
    const app = buildModuleServer(config(), [systemActionsModule, proposalsModule, policyModule, runsModule]);
    try {
      const as = (userId: string) => __setAuthIdentityForTests({ spaceId: space, userId });
      const query = (id: string, input: object) => app.inject({ method: "GET", url: `/api/v1/queries/${id}?input=${encodeURIComponent(JSON.stringify(input))}` });
      const command = (id: string, payload: object) => app.inject({ method: "POST", url: `/api/v1/actions/${id}`, headers: { "idempotency-key": randomUUID() }, payload });
      const accept = (body: object) => app.inject({ method: "POST", url: `/api/v1/proposals/${requestId}/accept`, headers: { "idempotency-key": randomUUID() }, payload: body });

      // Anyone else in the Space reads, chooses and accepts nothing (then leaves, so the conversation's readers are as before).
      await seedSpaceMember(db.pool, { space, user: peer });
      as(peer);
      expect((await query("schedule.request.options", { proposal_id: requestId })).statusCode).toBe(404);
      expect((await command("schedule.request.choose", { proposal_id: requestId, category: "automation", id: personal })).statusCode).toBe(404);
      expect((await accept({})).statusCode).toBe(404);
      await db.pool.query(`UPDATE space_memberships SET status='removed',updated_at=now() WHERE space_id=$1 AND user_id=$2`, [space, peer]);

      as(owner);
      const options = await query("schedule.request.options", { proposal_id: requestId });
      expect(options.statusCode, options.body).toBe(200);
      const shown = options.json().data;
      expect(shown).toMatchObject({ applies: true, action: "update", schedule_description: expect.stringMatching(/^every 45 minute/) });
      expect(shown.choices).toEqual(expect.arrayContaining([expect.objectContaining({ category: "automation", id: personal, title: "Mine", selected: false })]));
      // Accepting before choosing changes nothing.
      const early = await accept({ expected_revision: shown.card_revision });
      expect(early.statusCode, early.body).toBe(409);
      // A choice outside the request's kind is refused; an unknown item reads as not found.
      expect((await command("schedule.request.choose", { proposal_id: requestId, category: "daily_capture_report", id: randomUUID() })).json())
        .toMatchObject({ error: { metadata: { code: "schedule_request_kind_not_offered" } } });
      const unknown = await command("schedule.request.choose", { proposal_id: requestId, category: "automation", id: randomUUID() });
      expect(unknown.json(), unknown.body).toMatchObject({ error: { metadata: { code: "schedule_target_not_found" } } });
      const chosen = await command("schedule.request.choose", { proposal_id: requestId, category: "automation", id: personal });
      expect(chosen.statusCode, chosen.body).toBe(200);
      const revision = chosen.json().data.card_revision as string;
      // The revision before the choice no longer accepts.
      expect((await accept({ expected_revision: shown.card_revision })).statusCode).toBe(409);
      const accepted = await accept({ expected_revision: revision });
      expect(accepted.statusCode, accepted.body).toBe(200);
      const after = (await new PgAutomationRepository(db.pool).get(space, personal))!;
      expect(after).toMatchObject({ status: "active", owner_user_id: owner, project_id: null });
      expect(after.config_json).toMatchObject({ target_type: "agent_run", prompt: "Private.", schedule: { kind: "interval", every_minutes: 45 } });
      expect((await query("schedule.request.options", { proposal_id: requestId })).json().data).toMatchObject({ applies: false, card_revision: null, choices: [] });
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
    // The Agent reads back the state only.
    const status = await call(room, "schedule.request_status", { request_id: requestId });
    expect(data(status)).toMatchObject({ state: "applied", upcoming: [] });
    for (const leak of [personal, "Mine"]) expect(JSON.stringify(status.body)).not.toContain(leak);
    // A pause for the person's own Following topic is drafted the same way, without saying whether one exists.
    expect(data(await call(room, "schedule.request_own", { action: "set_status", kind: "source_goal", status: "paused", request_text: "Pause it" })))
      .toMatchObject({ state: "pending", upcoming: [] });
  });
});
