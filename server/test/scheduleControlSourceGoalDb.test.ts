import { runtimeConfig } from "./support/runtimeConfig.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { SourceGoalBindingSpec } from "@rainver/protocol";
import { type ServerConfig } from "../src/config.js";
import { loadConfig } from "../src/config.js";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { SourceGoalService, type GoalExecutionPort } from "../src/modules/sources/goals/service.js";
import { enqueueDueSourceGoals, runSourceGoalTick } from "../src/modules/sources/goals/worker.js";
import { SourceRecipeCreateService } from "../src/modules/sources/sourceRecipes/recipeCreateService.js";
import { SourceRecipeDryRunService } from "../src/modules/sources/sourceRecipes/recipeDryRunService.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { seedCustomSourceWorld, upsertCustomSourceSpacePolicy } from "./support/customSourceWorld.js";
import { sourcePolicyEnvelope } from "./support/customSourceFixtures.js";
import { seedProjectMainlineRoom, seedRun, seedServerRuntimeProfile, seedSpaceMember } from "./support/domainSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { previewNow } from "./support/sourceGoalPreview.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Schedule control of a followed topic on real PostgreSQL, with a real followed fixture (custom RSS Sources, preview,
// follow) and a stub Source executor (no network): any recurring rule within the usage limit its owner approved applies
// at once, slowing never lowers that limit (going back up needs no confirmation), a faster rule is refused here and by
// the service itself and skipped by the scheduler, a check queues once without moving the cadence, and a pause accepted
// on the person's own card stops collection, including its running Run.
const db = useTestDatabase(import.meta.filename);
const HOUR = 3_600_000;
let config: ServerConfig, root: string, host: string, space: string, owner: string, project: string, goal: string, version: string, authorRun: string;
const data = (response: OperationToolResponse) => (response.body as { data: Record<string, any> }).data;
const item = (id: string) => ({ external_id: id, title: `Robotics ${id}`, source_uri: `https://fixture.test/${id}`, published_at: "2026-10-26T00:00:00Z", snapshots: [], evidence: [] });
const executor: GoalExecutionPort = { async execute(_identity, _goal, spec, cursor) {
  return { output: { contract_version: "custom_source.handler_output.v1", items: [item(spec.reason)] }, fixture: { responses: [] }, source_kind: spec.reason,
    cursor: { ...cursor, watermark: "2026-10-26T00:00:00Z" }, filesRoot: root,
    envelope: sourcePolicyEnvelope({ allowed_network_origins: ["https://fixture.test"], retention_policy: "metadata_only", capture_policy: "reference_only" }), cleanup: async () => {} };
} };
type Run = Awaited<ReturnType<typeof seedCalendarRun>>;
const call = async (run: Run, name: string, args: object) =>
  await new CliAgentToolTransport(config).call(run, { name, id: randomUUID(), arguments: args }) as OperationToolResponse;
const goalRow = async () => (await db.pool.query(`SELECT g.status,g.budget_json,g.follow_json,g.compatibility_json,t.status AS task_status,t.next_run_at,t.last_run_at
  FROM source_goals g JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id WHERE g.id=$1`, [goal])).rows[0];
const ticks = async () => (await db.pool.query("SELECT id,status FROM jobs WHERE job_type='source_goal_tick' AND payload_json->>'goal_id'=$1", [goal])).rows;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["source_request_quota_state", "spaces", "users", "machines", "source_provider_connectors", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); project = randomUUID(); host = randomUUID();
  const identity = { spaceId: space, userId: owner };
  await seedCustomSourceWorld(db.pool, identity);
  await db.pool.query("UPDATE spaces SET type='personal' WHERE id=$1", [space]);
  await db.pool.query("INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Research','active',now(),now())", [project, space, owner]);
  await seedProjectMainlineRoom(db.pool, { space, project, owner });
  root = await mkdtemp(join(tmpdir(), "schedule-source-goal-"));
  config = runtimeConfig({ ...loadConfig({}), databaseUrl: db.connectionUri, rainverHome: root, artifactStorageRoot: join(root, "artifacts") });
  await upsertCustomSourceSpacePolicy(db.pool, space, { default_capture_policy: "reference_only", default_retention_policy: "metadata_only" });
  authorRun = randomUUID();
  await seedRun(db.pool, { id: authorRun, space, owner, agent: "goal-agent", version: "goal-agent-version" });
  const profile = (await db.pool.query<{ id: string }>("SELECT id FROM agent_runtime_profiles WHERE agent_id='goal-agent'")).rows[0]!.id;
  const service = new SourceGoalService(db.pool, config, executor);
  goal = (await service.create(identity, { intent: "Follow robotics research", includes: ["robotics"], agent_id: "goal-agent", runtime_profile_id: profile })).id;
  await db.pool.query("UPDATE runs SET instructed_by_user_id=$2,contract_snapshot_json=$3 WHERE id=$1", [authorRun, owner, { workflow_input_json: { source_goal: { goal_id: goal, purpose: "explore" } } }]);
  const specs: SourceGoalBindingSpec[] = [];
  const creator = new SourceRecipeCreateService(db.pool, config), dry = new SourceRecipeDryRunService(db.pool, config);
  for (const kind of ["feed", "api"]) {
    const made = await creator.createSource(identity, { name: kind, endpoint_url: `https://fixture.test/${kind}`, fetch_frequency: "manual", source_type: "rss", capture_policy: "reference_only", retention_policy: "metadata_only" });
    await dry.dryRunRecipeVersion(identity, made.connection.id, { recipe_version_id: made.recipe_version.id,
      fixture_content: `<rss><channel><item><title>Robotics ${kind}</title><guid>${kind}</guid><link>https://fixture.test/${kind}</link><pubDate>Mon, 26 Oct 2026 00:00:00 GMT</pubDate></item></channel></rss>` });
    await creator.activateRecipe(identity, made.connection.id, { recipe_version_id: made.recipe_version.id });
    specs.push({ source_connection_id: made.connection.id, source_channel_id: made.connection.source_channel_id, reason: kind, supports_history: true, implementation: { kind: "connector" } });
  }
  version = (await service.writeVersion(identity, { goal_id: goal, expected_revision: 0, plan: { title: "Robotics", summary: "Research coverage", sources: specs, limitations: [] } }, authorRun)).id;
  expect(await previewNow(service, identity, goal, version, new AbortController().signal)).toMatchObject({ complete: true });
  // The owner approves collecting at most once an hour.
  await service.follow(identity, goal, { version_id: version, idempotency_key: "first", interval_seconds: 3600 });
  // Its first collection happened an hour and a half ago.
  await db.pool.query("UPDATE scheduler_tasks SET last_run_at=now()-interval '90 minutes',next_run_at=now()+interval '30 minutes' WHERE task_type='source_goal_tick' AND task_key=$1", [goal]);
  await db.pool.query("DELETE FROM jobs WHERE job_type='source_goal_tick'");
});
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });

async function privateRun(): Promise<Run> {
  const run = await seedCalendarRun(db.pool, { space, instructingUser: owner });
  await seedServerRuntimeProfile(db.pool, { space, agent: run.agent_id!, hostId: host });
  await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [run.session_id, project]);
  await linkProjectAgent(db.pool, { space, project, agent: run.agent_id, user: run.instructed_by_user_id! });
  return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [run.id, project])).rows[0]!;
}

describe("schedule control of a followed topic", () => {
  it("takes any rule within the approved limit, keeps that limit when slowing, refuses and skips a faster rate, and checks once", async () => {
    const run = await privateRun();
    expect((await goalRow())).toMatchObject({ status: "running", task_status: "active", budget_json: { interval_seconds: 3600 }, follow_json: { interval_seconds: 3600 } });

    // Weekdays at 09:00 and 18:00 in Shanghai: every gap is at least an hour, so it applies at once.
    const weekdays = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "calendar", times: ["09:00", "18:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" } });
    expect(weekdays.httpStatus, JSON.stringify(weekdays.body)).toBe(200);
    expect(data(weekdays)).toMatchObject({ status: "active", schedule_description: expect.stringMatching(/09:00, 18:00.*Asia\/Shanghai.*at least 1 h apart/),
      explanation: expect.stringMatching(/approved .* is unchanged/) });
    let row = await goalRow();
    expect(row).toMatchObject({ budget_json: { interval_seconds: 3600 }, follow_json: { interval_seconds: 3600 },
      compatibility_json: { schedule: { kind: "calendar", times: ["09:00", "18:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" } } });
    const next = new Date(row.next_run_at);
    expect([[1, 0], [10, 0]]).toContainEqual([next.getUTCHours(), next.getUTCMinutes()]);
    expect(next.getTime()).toBeGreaterThanOrEqual(new Date(row.last_run_at).getTime() + HOUR);
    expect(data(weekdays).upcoming).toHaveLength(5);

    // Two times half an hour apart would collect faster than approved: refused with the owner's path, nothing changes.
    const faster = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "calendar", times: ["09:00", "09:30"], timezone: "UTC" } });
    expect(faster).toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_budget_confirmation_required" }, message: expect.stringMatching(/follow confirmation/) } } });
    expect((await goalRow()).compatibility_json.schedule.times).toEqual(["09:00", "18:00"]);

    // Slower (every 6 hours after each collection), then back to every 2 hours: no new confirmation, the limit never moved.
    const slower = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 360 } });
    expect(data(slower)).toMatchObject({ schedule_description: "about every 6 h after each collection" });
    row = await goalRow();
    expect(row).toMatchObject({ budget_json: { interval_seconds: 21600 }, follow_json: { interval_seconds: 3600 } });
    expect(row.compatibility_json).not.toHaveProperty("schedule");
    expect(new Date(row.next_run_at).getTime()).toBe(new Date(row.last_run_at).getTime() + 6 * HOUR);
    const back = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 120 } });
    expect(back.httpStatus, JSON.stringify(back.body)).toBe(200);
    row = await goalRow();
    expect(row).toMatchObject({ budget_json: { interval_seconds: 7200 }, follow_json: { interval_seconds: 3600 } });
    expect(new Date(row.next_run_at).getTime()).toBe(new Date(row.last_run_at).getTime() + 2 * HOUR);

    // The service refuses a faster rate itself (no path around the owner's follow confirmation).
    const service = new SourceGoalService(db.pool, config, executor);
    await expect(service.feedback({ spaceId: space, userId: owner }, goal, { kind: "schedule", idempotency_key: "fast", schedule: { kind: "interval", every_minutes: 30 } }))
      .rejects.toMatchObject({ statusCode: 409, message: "source_goal_feedback_requires_confirmation" });
    expect((await goalRow()).budget_json.interval_seconds).toBe(7200);

    // Check once now: one collection queued, its cadence unchanged.
    const before = await goalRow();
    const check = await call(run, "schedule.run_now", { category: "source_goal", id: goal });
    expect(check.httpStatus, JSON.stringify(check.body)).toBe(200);
    expect(data(check)).toMatchObject({ run_request: { status: "queued", job_id: expect.any(String) }, next_run_at: new Date(before.next_run_at).toISOString() });
    expect(await ticks()).toEqual([{ id: data(check).run_request.job_id, status: "pending" }]);
    expect(data(await call(run, "schedule.run_now", { category: "source_goal", id: goal }))).toMatchObject({ run_request: { status: "in_progress" } });
    expect(await ticks()).toHaveLength(1);
    expect((await goalRow()).next_run_at).toEqual(before.next_run_at);

    // Even a stored rule faster than approved is collected no more often than approved by the real scheduler: its next
    // slot is delayed to the limit after the slot just admitted (its due time), never sooner.
    await db.pool.query("DELETE FROM jobs WHERE job_type='source_goal_tick'");
    await db.pool.query(`UPDATE source_goals SET compatibility_json=compatibility_json||'{"schedule":{"kind":"cron","expressions":["*/15 * * * *"],"timezone":"UTC"}}'::jsonb WHERE id=$1`, [goal]);
    const due = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, due.toISOString()]);
    await enqueueDueSourceGoals(db.pool, config);
    expect(await ticks()).toHaveLength(1);
    row = await goalRow();
    expect(new Date(row.next_run_at).getTime()).toBe(due.getTime() + HOUR);
    expect(new Date(row.last_run_at).getTime()).toBe(due.getTime());

    const status = await listMonitoringStatus(db.pool, config, run.id, space, { categories: ["source_goal"] });
    expect(status.modelResult).toMatchObject({ ok: true, items: [{ id: goal, delivery: "scheduled", cadence: expect.stringMatching(/at least 1 h apart/) }] });
  });

  it("keeps a daily rule daily across DST and late heartbeats, takes long and anchored intervals as rules, and resumes within its limit and rule", async () => {
    const run = await privateRun();
    // The owner approved at most once a day.
    await db.pool.query(`UPDATE source_goals SET follow_json=follow_json||'{"interval_seconds":86400}'::jsonb,budget_json=budget_json||'{"interval_seconds":86400}'::jsonb WHERE id=$1`, [goal]);
    // A daily 09:00 in Berlin: its spring-forward day is 23 real hours, still one a day on its clock, so it applies.
    const daily = { kind: "calendar", times: ["09:00"], timezone: "Europe/Berlin" };
    const applied = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: daily });
    expect(applied.httpStatus, JSON.stringify(applied.body)).toBe(200);
    const { nextGoalCollection, upcomingGoalCollections } = await import("../src/modules/sources/goals/cadence.js");
    const cadence = { budget_json: { interval_seconds: 86400 }, follow_json: { interval_seconds: 86400 }, compatibility_json: { schedule: daily } };
    // A sweep 7 s after the 09:00 slot still takes the next day's 09:00, not the day after.
    expect(nextGoalCollection(cadence, new Date("2027-01-10T08:00:00Z"), new Date("2027-01-10T08:00:07Z"))!.toISOString()).toBe("2027-01-11T08:00:00.000Z");
    // The 23-hour day: its slot is delayed to a full day after the previous one (10:00 summer time), not skipped,
    // and the upcoming times show it; the 25-hour autumn day brings it back to 09:00.
    expect(nextGoalCollection(cadence, new Date("2027-03-27T08:00:00Z"), new Date("2027-03-27T08:00:05Z"))!.toISOString()).toBe("2027-03-28T08:00:00.000Z");
    expect(upcomingGoalCollections(cadence, new Date("2027-03-27T08:00:00Z"), 3).map((d) => d.toISOString()))
      .toEqual(["2027-03-27T08:00:00.000Z", "2027-03-28T08:00:00.000Z", "2027-03-29T08:00:00.000Z"]);
    expect(nextGoalCollection(cadence, new Date("2027-10-30T08:00:00Z"), new Date("2027-10-30T08:00:05Z"))!.toISOString()).toBe("2027-10-31T08:00:00.000Z");
    expect(nextGoalCollection(cadence, new Date("2027-10-31T08:00:00Z"), new Date("2027-10-31T08:00:05Z"))!.toISOString()).toBe("2027-11-01T08:00:00.000Z");
    // Two times 23 wall-clock hours apart stay refused.
    expect(await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "calendar", times: ["09:00", "08:00"], weekdays: [1, 2], timezone: "UTC" } }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_budget_confirmation_required" } } } });

    // Every 14 days is beyond the budget field's 7 days: kept as a rule, the approved limit untouched.
    const fortnight = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 20160 } });
    expect(fortnight.httpStatus, JSON.stringify(fortnight.body)).toBe(200);
    let row = await goalRow();
    expect(row).toMatchObject({ budget_json: { interval_seconds: 86400 }, follow_json: { interval_seconds: 86400 }, compatibility_json: { schedule: { kind: "interval", every_minutes: 20160 } } });
    // An explicit anchor keeps its phase.
    const anchor = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 2 * 86_400_000).toISOString();
    const anchored = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 2880, anchor_at: anchor } });
    expect(anchored.httpStatus, JSON.stringify(anchored.body)).toBe(200);
    row = await goalRow();
    expect(row.compatibility_json.schedule).toEqual({ kind: "interval", every_minutes: 2880, anchor_at: anchor });
    expect(new Date(row.next_run_at).toISOString()).toBe(anchor);

    // Back to a plain daily interval; collected ten minutes ago, paused and resumed: not again before a day has passed.
    await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 1440 } });
    expect(data(await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" }))).toMatchObject({ status: "paused" });
    const last = new Date(Math.floor(Date.now() / 1000) * 1000 - 10 * 60_000);
    await db.pool.query("UPDATE scheduler_tasks SET last_run_at=$2 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, last.toISOString()]);
    const resumed = await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "active" });
    expect(resumed.httpStatus, JSON.stringify(resumed.body)).toBe(200);
    expect(new Date((await goalRow()).next_run_at).getTime()).toBe(last.getTime() + 86_400_000);
    // With a rule that ended while paused, a resume has nothing due (no collection outside its start and end).
    await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" });
    await db.pool.query(`UPDATE source_goals SET compatibility_json=compatibility_json||jsonb_build_object('schedule',jsonb_build_object('kind','calendar','times',jsonb_build_array('09:00'),'timezone','UTC','ends_at',$2::text)) WHERE id=$1`, [goal, new Date(Date.now() - 86_400_000).toISOString()]);
    await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "active" });
    row = await goalRow();
    expect(row).toMatchObject({ status: "running", next_run_at: null });
    await enqueueDueSourceGoals(db.pool, config);
    expect(await ticks()).toHaveLength(0);
  });

  it("collects once at a later time within its limit: a check now leaves it, the scheduler takes it, then nothing is due", async () => {
    const run = await privateRun();
    const HOUR_MS = 3_600_000;
    // Collected 30 minutes ago with a one-hour limit: one collection in 10 minutes is delayed to the limit and shown so.
    const last = new Date(Math.floor(Date.now() / 1000) * 1000 - 30 * 60_000);
    await db.pool.query("UPDATE scheduler_tasks SET last_run_at=$2 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, last.toISOString()]);
    const soon = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 10 * 60_000).toISOString();
    const early = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "once", at: soon } });
    expect(early.httpStatus, JSON.stringify(early.body)).toBe(200);
    expect(data(early)).toMatchObject({ next_run_at: new Date(last.getTime() + HOUR_MS).toISOString(), upcoming: [new Date(last.getTime() + HOUR_MS).toISOString()] });
    // Later than the limit: at its time.
    const at = new Date(Math.ceil(Date.now() / 60_000) * 60_000 + 3 * HOUR_MS).toISOString();
    const single = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "once", at } });
    expect(single.httpStatus, JSON.stringify(single.body)).toBe(200);
    expect(data(single)).toMatchObject({ next_run_at: at, upcoming: [at], explanation: expect.stringMatching(/nothing more is due/) });
    expect(await goalRow()).toMatchObject({ budget_json: { interval_seconds: 3600 }, follow_json: { interval_seconds: 3600 }, compatibility_json: { schedule: { kind: "once", at } } });
    // A check now does not take or move it.
    expect(data(await call(run, "schedule.run_now", { category: "source_goal", id: goal }))).toMatchObject({ run_request: { status: "queued" }, next_run_at: at });
    await db.pool.query("DELETE FROM jobs WHERE job_type='source_goal_tick'");
    // Its time comes (moved here to just now): the scheduler collects it once, then nothing is due.
    const due = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000).toISOString();
    await db.pool.query("UPDATE source_goals SET compatibility_json=jsonb_set(compatibility_json,'{schedule,at}',to_jsonb($2::text)) WHERE id=$1", [goal, due]);
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, due]);
    await enqueueDueSourceGoals(db.pool, config);
    expect(await ticks()).toHaveLength(1);
    expect(await goalRow()).toMatchObject({ status: "running", task_status: "active", next_run_at: null });
    await enqueueDueSourceGoals(db.pool, config);
    expect(await ticks()).toHaveLength(1);
  });

  it("never delays a slot past its rule's end: refused when nothing would collect, exactly at the end taken, then nothing due", async () => {
    const { nextGoalCollection, upcomingGoalCollections } = await import("../src/modules/sources/goals/cadence.js");
    // The reported case: due at 08:45 with a one-hour limit, every hour from 09:10 until 09:15: 09:45 is past its end.
    const rule = (ends_at?: string) => ({ budget_json: { interval_seconds: 3600 }, follow_json: { interval_seconds: 3600 },
      compatibility_json: { schedule: { kind: "interval", every_minutes: 60, anchor_at: "2026-12-18T09:10:00Z", ...(ends_at ? { ends_at } : {}) } } });
    const due = new Date("2026-12-18T08:45:00Z"), at = new Date("2026-12-18T09:00:00Z");
    expect(nextGoalCollection(rule("2026-12-18T09:15:00Z"), due, at)).toBeNull();
    // Exactly at its end is still taken, then nothing; with no end the delay stays as before.
    expect(nextGoalCollection(rule("2026-12-18T09:45:00Z"), due, at)?.toISOString()).toBe("2026-12-18T09:45:00.000Z");
    expect(upcomingGoalCollections(rule("2026-12-18T09:45:00Z"), new Date("2026-12-18T09:45:00Z"), 5).map((d) => d.toISOString())).toEqual(["2026-12-18T09:45:00.000Z"]);
    expect(nextGoalCollection(rule(), due, at)?.toISOString()).toBe("2026-12-18T09:45:00.000Z");

    const run = await privateRun();
    const MIN = 60_000;
    const base = Math.ceil(Date.now() / MIN) * MIN;
    const last = new Date(base - 30 * MIN);
    await db.pool.query("UPDATE scheduler_tasks SET last_run_at=$2,next_run_at=$3 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, last.toISOString(), new Date(base + 30 * MIN).toISOString()]);
    const before = await goalRow();
    const ending = (end: number) => ({ kind: "interval", every_minutes: 60, anchor_at: new Date(base + 10 * MIN).toISOString(), ends_at: new Date(end).toISOString() });
    // Its slots lie within its gaps, but the limit since the last collection pushes each past its end: refused, unchanged.
    const never = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: ending(base + 15 * MIN) });
    expect(never).toMatchObject({ httpStatus: 422, body: { error: { metadata: { code: "schedule_invalid" }, message: expect.stringMatching(/never collect/) } } });
    const service = new SourceGoalService(db.pool, config, executor);
    await expect(service.feedback({ spaceId: space, userId: owner }, goal, { kind: "schedule", idempotency_key: "past-end", schedule: ending(base + 15 * MIN) }))
      .rejects.toMatchObject({ statusCode: 422, message: "source_goal_schedule_invalid" });
    expect(await goalRow()).toMatchObject({ compatibility_json: before.compatibility_json, next_run_at: before.next_run_at });
    // The limit lands exactly at its end: taken, collecting then.
    const exact = await call(run, "schedule.update", { category: "source_goal", id: goal, schedule: ending(base + 30 * MIN) });
    expect(exact.httpStatus, JSON.stringify(exact.body)).toBe(200);
    expect(data(exact)).toMatchObject({ next_run_at: new Date(base + 30 * MIN).toISOString(), upcoming: [new Date(base + 30 * MIN).toISOString()] });

    // The sweep: a slot admitted whose next one the limit pushes past the end leaves nothing due, and status says so.
    const slot = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000);
    await db.pool.query(`UPDATE source_goals SET compatibility_json=compatibility_json||jsonb_build_object('schedule',$2::jsonb) WHERE id=$1`,
      [goal, JSON.stringify({ kind: "interval", every_minutes: 60, anchor_at: new Date(slot.getTime() + 25 * MIN).toISOString(), ends_at: new Date(slot.getTime() + 30 * MIN).toISOString() })]);
    await db.pool.query("UPDATE scheduler_tasks SET last_run_at=$2,next_run_at=$3 WHERE task_type='source_goal_tick' AND task_key=$1", [goal, new Date(slot.getTime() - HOUR).toISOString(), slot.toISOString()]);
    await enqueueDueSourceGoals(db.pool, config);
    expect(await ticks()).toHaveLength(1);
    expect(await goalRow()).toMatchObject({ status: "running", task_status: "active", next_run_at: null });
    const status = await listMonitoringStatus(db.pool, config, run.id, space, { categories: ["source_goal"] });
    expect(status.modelResult).toMatchObject({ items: [{ id: goal, next_run_at: null, next_step: expect.stringMatching(/no slot left/) }] });
    // A resume reports that nothing is due instead of promising a collection.
    await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" });
    const resumed = await call(run, "schedule.set_status", { category: "source_goal", id: goal, status: "active" });
    expect(data(resumed)).toMatchObject({ status: "active", next_run_at: null, upcoming: [], explanation: expect.stringMatching(/nothing automatic is due/) });
  });

  it("lets any writer of a Project topic's Project manage its timing within the owner's limit, never a viewer, its content or someone's personal topic", async () => {
    // The followed topic becomes a Project topic on the owner's Sources (offered to the Project when they followed it).
    await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [space]);
    await db.pool.query("UPDATE source_goals SET project_id=$2 WHERE id=$1", [goal, project]);
    await db.pool.query("UPDATE source_connections SET project_id=$2 WHERE space_id=$1", [space, project]);
    // As if previewed in the Project: the bindings' authority fingerprints follow the Sources' Project.
    const { goalSourceRow, goalSourceFingerprint } = await import("../src/modules/sources/goals/access.js");
    for (const binding of (await db.pool.query<{ id: string; spec_json: SourceGoalBindingSpec }>("SELECT id,spec_json FROM source_goal_bindings WHERE goal_id=$1", [goal])).rows) {
      const source = await goalSourceRow(db.pool, space, binding.spec_json);
      await db.pool.query("UPDATE source_goal_bindings SET fixture_json=jsonb_set(fixture_json,'{authority_sha256}',to_jsonb($2::text)) WHERE id=$1", [binding.id, goalSourceFingerprint(source!)]);
    }
    const writer = randomUUID(), viewer = randomUUID();
    for (const [user, role] of [[writer, "member"], [viewer, "viewer"]] as const) {
      await seedSpaceMember(db.pool, { space, user });
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
    }
    const turn = async (user: string) => {
      const seeded = await seedCalendarRun(db.pool, { space, instructingUser: user });
      await seedServerRuntimeProfile(db.pool, { space, agent: seeded.agent_id!, hostId: host });
      await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [seeded.session_id, project]);
      await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
      return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [seeded.id, project])).rows[0]!;
    };
    const writerRun = await turn(writer);
    const rule = { kind: "calendar", times: ["09:00", "18:00"], timezone: "UTC" };
    const changed = await call(writerRun, "schedule.update", { category: "source_goal", id: goal, schedule: rule });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect((await goalRow())).toMatchObject({ budget_json: { interval_seconds: 3600 }, follow_json: { interval_seconds: 3600 }, compatibility_json: { schedule: rule } });
    // Faster than the owner approved stays the owner's follow confirmation.
    expect(await call(writerRun, "schedule.update", { category: "source_goal", id: goal, schedule: { kind: "interval", every_minutes: 30 } }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_budget_confirmation_required" } } } });
    // Pause, resume and a check now, by the writer; the collection still runs on the owner's Source.
    expect(data(await call(writerRun, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" }))).toMatchObject({ status: "paused" });
    expect((await goalRow()).status).toBe("paused");
    const resumed = await call(writerRun, "schedule.set_status", { category: "source_goal", id: goal, status: "active" });
    expect(resumed.httpStatus, JSON.stringify(resumed.body)).toBe(200);
    expect((await goalRow())).toMatchObject({ status: "running", task_status: "active" });
    expect((await db.pool.query("SELECT user_id FROM scheduler_tasks WHERE task_type='source_goal_tick' AND task_key=$1", [goal])).rows[0]).toEqual({ user_id: owner });
    const check = await call(writerRun, "schedule.run_now", { category: "source_goal", id: goal });
    expect(check.httpStatus, JSON.stringify(check.body)).toBe(200);
    expect(data(check)).toMatchObject({ run_request: { status: "queued" } });
    // The topic's content stays its owner's: a writer's exclusion is refused by the same command.
    const { operationRuntime } = await import("../src/modules/systemActions/operations/runtime.js");
    const { sessionActor } = await import("../src/modules/systemActions/operations/actor.js");
    const content = await (await operationRuntime(config)).execute("source.goal.feedback",
      { goal_id: goal, kind: "exclude_term", term: "robotics", idempotency_key: "writer-term" }, sessionActor({ spaceId: space, userId: writer }), randomUUID());
    expect(content.http_status).toBeGreaterThanOrEqual(400);
    expect((await goalRow()).follow_json.rules?.excluded_terms ?? []).toEqual([]);
    // A viewer reads it and changes nothing.
    const viewerRun = await turn(viewer);
    expect(await call(viewerRun, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_not_permitted" } } } });
    // The owner's personal topic is not the Project's: the writer cannot even address it.
    await db.pool.query("UPDATE source_goals SET project_id=NULL WHERE id=$1", [goal]);
    await db.pool.query("UPDATE source_connections SET project_id=NULL WHERE space_id=$1", [space]);
    expect(await call(writerRun, "schedule.set_status", { category: "source_goal", id: goal, status: "paused" }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_target_not_found" } } } });
    expect((await goalRow()).status).toBe("running");
  });

  it("pauses from the person's own card in a shared conversation: collection stops, including its running Run", async () => {
    const roomId = (await db.pool.query<{ id: string }>("SELECT id FROM rooms WHERE project_id=$1 AND is_mainline", [project])).rows[0]!.id;
    const room = await seedCalendarRun(db.pool, { space, instructingUser: owner, room: { id: roomId, project } });
    await seedServerRuntimeProfile(db.pool, { space, agent: room.agent_id!, hostId: host });
    // A collection is queued and one of the topic's Runs is still running.
    const own = await privateRun();
    expect(data(await call(own, "schedule.run_now", { category: "source_goal", id: goal }))).toMatchObject({ run_request: { status: "queued" } });
    await db.pool.query("UPDATE runs SET status='running' WHERE id=$1", [authorRun]);

    const asked = await call(room, "schedule.request_own", { action: "set_status", kind: "source_goal", status: "paused", request_text: "Pause my robotics topic" });
    expect(asked.httpStatus, JSON.stringify(asked.body)).toBe(200);
    const requestId = data(asked).request_id as string;
    expect(JSON.stringify(asked.body)).not.toContain(goal);
    expect((await goalRow()).status).toBe("running");

    const { buildModuleServer } = await import("./support/moduleServer.js");
    const { systemActionsModule } = await import("../src/modules/systemActions/index.js");
    const { proposalsModule } = await import("../src/modules/proposals/index.js");
    const { policyModule } = await import("../src/modules/policy/index.js");
    const { runsModule } = await import("../src/modules/runs/routeModule.js");
    const { __setAuthIdentityForTests } = await import("../src/modules/auth/identity.js");
    const app = buildModuleServer(config, [systemActionsModule, proposalsModule, policyModule, runsModule]);
    try {
      __setAuthIdentityForTests({ spaceId: space, userId: owner });
      const options = await app.inject({ method: "GET", url: `/api/v1/queries/schedule.request.options?input=${encodeURIComponent(JSON.stringify({ proposal_id: requestId }))}` });
      expect(options.statusCode, options.body).toBe(200);
      expect(options.json().data.choices).toEqual(expect.arrayContaining([expect.objectContaining({ category: "source_goal", id: goal })]));
      const chosen = await app.inject({ method: "POST", url: "/api/v1/actions/schedule.request.choose", headers: { "idempotency-key": randomUUID() }, payload: { proposal_id: requestId, category: "source_goal", id: goal } });
      expect(chosen.statusCode, chosen.body).toBe(200);
      const accepted = await app.inject({ method: "POST", url: `/api/v1/proposals/${requestId}/accept`, headers: { "idempotency-key": randomUUID() }, payload: { expected_revision: chosen.json().data.card_revision } });
      expect(accepted.statusCode, accepted.body).toBe(200);
    } finally {
      __setAuthIdentityForTests(null);
      await app.close();
    }
    // Paused with nothing due; the running Run was stopped after the acceptance committed (not left cancelling).
    expect(await goalRow()).toMatchObject({ status: "paused", task_status: "paused", next_run_at: null });
    expect((await db.pool.query("SELECT status FROM runs WHERE id=$1", [authorRun])).rows[0].status).toBe("cancelled");
    // The queued collection finds the topic paused and collects nothing.
    expect(await runSourceGoalTick(db.pool, config, goal, space, executor)).toMatchObject({ status: "stopped" });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM source_goal_runs WHERE goal_id=$1", [goal])).rows[0].n).toBe(0);
    expect(data(await call(room, "schedule.request_status", { request_id: requestId }))).toMatchObject({ state: "applied" });
  });

  it("its real collection asks the shared work decision first: a removed owner, or a Project topic whose owner lost write, collects nothing; a handover to a writer collects again", async () => {
    let calls = 0;
    const counting: GoalExecutionPort = { async execute(...args) { calls += 1; return executor.execute(...args); } };
    const runs = async () => (await db.pool.query("SELECT count(*)::int AS n FROM source_goal_runs WHERE goal_id=$1", [goal])).rows[0].n as number;
    // The owner leaves the Space: refused at dequeue with the decision's code, nothing read or written.
    await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2", [space, owner]);
    expect(await runSourceGoalTick(db.pool, config, goal, space, counting)).toEqual({ status: "refused", error: "work_resource_owner_left" });
    expect([calls, await runs()]).toEqual([0, 0]);
    await db.pool.query("UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2", [space, owner]);
    // A Project topic in a team Space: its owner is its basis; a Project manager's or creator's authority never stands in.
    const writer = randomUUID();
    await db.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [space]);
    await seedSpaceMember(db.pool, { space, user: writer });
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, writer]);
    await db.pool.query("UPDATE source_goals SET project_id=$2 WHERE id=$1", [goal, project]);
    await db.pool.query("UPDATE projects SET owner_user_id=$2 WHERE id=$1", [project, writer]);
    await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2", [space, owner]);
    expect(await runSourceGoalTick(db.pool, config, goal, space, counting)).toEqual({ status: "refused", error: "work_resource_owner_left" });
    expect([calls, await runs()]).toEqual([0, 0]);
    // An archived Project runs nothing of its work either.
    await db.pool.query("UPDATE projects SET owner_user_id=$2,status='archived' WHERE id=$1", [project, owner]);
    expect(await runSourceGoalTick(db.pool, config, goal, space, counting)).toEqual({ status: "refused", error: "work_project_not_active" });
    expect([calls, await runs()]).toEqual([0, 0]);
    await db.pool.query("UPDATE projects SET status='active' WHERE id=$1", [project]);
    // Active again with its owner writing it: the decision admits it (the collection itself is covered above).
    expect(await runSourceGoalTick(db.pool, config, goal, space, counting)).toHaveProperty("results");
  });

  it("a collection whose Project is archived while it runs writes nothing (the commit's write decision), keeps its bindings schedulable and pauses or announces nothing; once active again the next round collects", async () => {
    // The followed topic is a Project topic on the owner's Sources in that Project.
    await db.pool.query("UPDATE source_goals SET project_id=$2 WHERE id=$1", [goal, project]);
    await db.pool.query("UPDATE source_connections SET project_id=$2 WHERE space_id=$1", [space, project]);
    const { goalSourceRow, goalSourceFingerprint } = await import("../src/modules/sources/goals/access.js");
    for (const binding of (await db.pool.query<{ id: string; spec_json: SourceGoalBindingSpec }>("SELECT id,spec_json FROM source_goal_bindings WHERE goal_id=$1", [goal])).rows) {
      const source = await goalSourceRow(db.pool, space, binding.spec_json);
      await db.pool.query("UPDATE source_goal_bindings SET fixture_json=jsonb_set(fixture_json,'{authority_sha256}',to_jsonb($2::text)) WHERE id=$1", [binding.id, goalSourceFingerprint(source!)]);
    }
    const bindings = async () => (await db.pool.query("SELECT id,status,failures,lease_token,retry_at,cursor_json FROM source_goal_bindings WHERE goal_id=$1 ORDER BY id", [goal])).rows;
    const collected = async () => (await db.pool.query("SELECT count(*)::int AS n FROM source_goal_items WHERE goal_id=$1", [goal])).rows[0].n as number;
    const notices = async () => (await db.pool.query("SELECT count(*)::int AS n FROM activity_records WHERE space_id=$1 AND activity_type='operational_alert'", [space])).rows[0].n as number;
    const before = await bindings(), quiet = await notices(), had = await collected();
    let calls = 0;
    const archiving: GoalExecutionPort = { async execute(...args) {
      calls += 1;
      await db.pool.query("UPDATE projects SET status='archived' WHERE id=$1", [project]);
      return executor.execute(...args);
    } };
    const refused = await runSourceGoalTick(db.pool, config, goal, space, archiving) as { results: { status: string; error?: string }[] };
    expect(calls).toBeGreaterThan(0);
    expect(refused.results.map((result) => [result.status, result.error])).toEqual(before.map(() => ["failed", "work_project_not_active"]));
    expect(await collected()).toBe(had);
    // No failure is counted, nothing is paused or backed off, no lease is left: the bindings are as schedulable as before.
    expect(await bindings()).toEqual(before);
    expect(await notices()).toBe(quiet);
    expect((await db.pool.query("SELECT outcome,failure_code FROM work_run_records WHERE item_id=$1 ORDER BY started_at", [goal])).rows)
      .toEqual(before.map(() => ({ outcome: "unverified", failure_code: null })));
    // While archived nothing starts; active again, the same bindings collect and land.
    expect(await runSourceGoalTick(db.pool, config, goal, space, executor)).toEqual({ status: "refused", error: "work_project_not_active" });
    await db.pool.query("UPDATE projects SET status='active' WHERE id=$1", [project]);
    const resumed = await runSourceGoalTick(db.pool, config, goal, space, executor) as { results: { status: string }[] };
    expect(resumed.results.map((result) => result.status)).toEqual(before.map(() => "succeeded"));
    expect(await collected()).toBeGreaterThan(had);
    expect((await bindings()).map((binding) => [binding.status, binding.lease_token])).toEqual(before.map(() => ["active", null]));
  });
});
