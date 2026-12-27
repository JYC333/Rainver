import { createDefaultProposalApplierRegistry } from "../src/composition/proposalAppliers.js";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CliAgentToolTransport } from "../src/modules/runs/cliToolTransport.js";
import type { OperationToolResponse } from "../src/modules/systemActions/operations/agentResult.js";
import { listMonitoringStatus } from "../src/modules/monitoringStatus/monitoringStatusTool.js";
import { PgProposalApplyService } from "../src/modules/proposals/applyService.js";
import { enqueueDueMonitoring } from "../src/modules/sources/monitoring/heartbeat.js";
import { linkProjectAgent, seedCalendarRun } from "./support/calendarRun.js";
import { monitoringFixture } from "./support/monitoringFixture.js";
import { seedSpaceMember } from "./support/domainSeeds.js";

// Schedule control of confirmed Project information monitoring on real PostgreSQL: any recurring rule drafts the
// owner's approval (nothing changes until it is accepted, and the current schedule keeps running), pause/resume and
// run-once use the monitoring commands, and the real heartbeat then collects on every slot of the accepted rule —
// several a day, separate from the daily digest. arXiv is never called (runs are only admitted, not executed).
const { db, space, owner, project, identity, config, service, scope, accept, offerSource } = monitoringFixture(import.meta.filename);
type Run = Awaited<ReturnType<typeof seedCalendarRun>>;
const dailyScope = () => ({ ...scope(), schedule: { collection_time: "22:00", stop_time: "23:45", digest_time: "07:00", recent_window_candidates: 100 } });
const data = (response: OperationToolResponse) => (response.body as { data: Record<string, any> }).data;
const HOUR = 3_600_000;
// The fake clock is restored even when a test fails between faking and its own restore.
afterEach(() => { vi.useRealTimers(); });

async function ownTurn(): Promise<Run> {
  const run = await seedCalendarRun(db.pool, { space, instructingUser: owner });
  await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [run.session_id, project]);
  await linkProjectAgent(db.pool, { space, project, agent: run.agent_id, user: run.instructed_by_user_id! });
  return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [run.id, project])).rows[0]!;
}
const call = async (run: Run, name: string, args: object) =>
  await new CliAgentToolTransport(config()).call(run, { name, id: randomUUID(), arguments: args }) as OperationToolResponse;
const monitoringId = async () => (await db.pool.query("SELECT id FROM project_information_monitorings WHERE project_id=$1", [project])).rows[0].id as string;
const task = async () => (await db.pool.query("SELECT status,next_run_at,metadata_json FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND metadata_json->>'project_id'=$1", [project])).rows[0];
const operations = async () => (await db.pool.query("SELECT id,status,progress_json FROM project_operations WHERE project_id=$1 AND progress_json->>'purpose'='information_monitoring' ORDER BY created_at", [project])).rows;
const proposal = async (id: string) => (await db.pool.query("SELECT status,title,payload_json FROM proposals WHERE id=$1", [id])).rows[0];
async function heartbeat(at: Date) {
  vi.useFakeTimers({ toFake: ["Date"], now: at });
  try {
    await enqueueDueMonitoring(db.pool, config(), at);
  } finally {
    vi.useRealTimers();
  }
}

describe("Project monitoring under schedule control", () => {
  it("retimes in place in any zone of its own, drafts the owner's approval for a new digest time, then collects on every slot", async () => {
    const version = await accept(dailyScope());
    const run = await ownTurn();
    const before = await task();
    expect(before.status).toBe("active");

    // Weekdays at two times in another zone: a rule of its own zone, set at once; the Project's day and digest stay UTC.
    const weekdays = await call(run, "schedule.update", { category: "project_monitoring", id: await monitoringId(),
      schedule: { kind: "calendar", times: ["08:00", "20:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" } });
    expect(weekdays.httpStatus, JSON.stringify(weekdays.body)).toBe(200);
    expect(data(weekdays).confirmation).toBeUndefined();
    expect(data(weekdays)).toMatchObject({ status: "active", explanation: expect.stringMatching(/^Changed in place/),
      schedule_description: expect.stringMatching(/08:00, 20:00 \(Asia\/Shanghai\).*complete local day at 07:00 \(UTC\)/) });
    let state = await service().state(identity, project);
    const shanghai = state.active!;
    expect(shanghai).toMatchObject({ rule_id: version.rule_id, config: { timezone: "UTC", schedule: { digest_time: "07:00",
      collection: { kind: "calendar", times: ["08:00", "20:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" } } } });
    const shanghaiNext = new Date((await task()).next_run_at);
    expect([0, 12]).toContain(shanghaiNext.getUTCHours());

    // A new digest time is the Project owner's: drafted beside the current timing, nothing changes until accepted.
    const drafted = await service().propose(identity, project, { monitoring_id: await monitoringId(), expected_active_version_id: shanghai.id, idempotency_key: "digest-06",
      config: { ...shanghai.config, schedule: { ...shanghai.config.schedule!, digest_time: "06:00" } } });
    const card = await proposal(String(drafted.proposal!.id));
    expect(card).toMatchObject({ status: "pending", title: "Change when Project monitoring collects",
      payload_json: { proposed_content: expect.stringMatching(/^New: collects .*Asia\/Shanghai.*at 06:00 \(UTC\).*Current, kept until this is accepted: collects .*at 07:00 \(UTC\)/) } });
    state = await service().state(identity, project);
    expect(state.active!.id).toBe(shanghai.id);
    expect(state.schedule).toMatchObject({ digest_time: "07:00", proposed: { proposal_id: String(drafted.proposal!.id), digest_time: "06:00" } });
    expect(new Date((await task()).next_run_at).toISOString()).toBe(shanghaiNext.toISOString());
    const weekdaysDraft = String(drafted.proposal!.id);

    // Every two hours in its own zone instead: already collecting automatically, so the Project sets it at once
    // (ADR 0039 §1) — no card; the outdated timing draft is superseded; the relevance rule and history stay.
    const everyTwoHours = await call(run, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "interval", every_minutes: 120 } });
    expect(everyTwoHours.httpStatus, JSON.stringify(everyTwoHours.body)).toBe(200);
    expect(data(everyTwoHours).confirmation).toBeUndefined();
    expect(data(everyTwoHours).explanation).toMatch(/^Changed in place/);
    expect((await proposal(weekdaysDraft)).status).toBe("superseded");
    state = await service().state(identity, project);
    const active = state.active!;
    expect(active.id).not.toBe(version.id);
    expect(active.rule_id).toBe(version.rule_id);
    expect(active.backfill_plan_id).toBe(version.backfill_plan_id);
    expect(active.config).toMatchObject({ timezone: "UTC", schedule: { collection: { kind: "interval", every_minutes: 120 }, digest_time: "07:00", recent_window_candidates: 100 } });
    expect(active.config.schedule).not.toHaveProperty("collection_time");
    expect(state.schedule).toMatchObject({ confirmed: true, rule: { kind: "interval", every_minutes: 120 }, proposed: null });
    const slot = new Date((await task()).next_run_at);
    expect(slot.getTime() - Date.now()).toBeGreaterThan(HOUR);
    expect(slot.getTime() - Date.now()).toBeLessThanOrEqual(2 * HOUR + 60_000); // anchored at a whole minute

    // The same rule again is not a new approval.
    const same = data(await call(run, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "interval", every_minutes: 120 } }));
    expect(same.explanation).toMatch(/already when it collects/);
    expect(same.confirmation).toBeUndefined();

    // Run once now: one check under the active version; the next slot does not move.
    const once = await call(run, "schedule.run_now", { category: "project_monitoring", id: await monitoringId() });
    expect(once.httpStatus, JSON.stringify(once.body)).toBe(200);
    expect(data(once)).toMatchObject({ run_request: { job_id: expect.any(String), status: "started" }, next_run_at: slot.toISOString() });
    expect(await operations()).toHaveLength(1);
    expect(new Date((await task()).next_run_at).toISOString()).toBe(slot.toISOString());

    expect(data(await call(run, "schedule.set_status", { category: "project_monitoring", id: await monitoringId(), status: "paused" })))
      .toMatchObject({ status: "paused", next_run_at: null, upcoming: [] });
    expect(data(await call(run, "schedule.set_status", { category: "project_monitoring", id: await monitoringId(), status: "active" })))
      .toMatchObject({ status: "active", next_run_at: slot.toISOString() });

    // The slot arrives while that check still works: it waits for it, keeping its identity, instead of a second run.
    await heartbeat(new Date(slot.getTime() + 1000));
    expect(await operations()).toHaveLength(1);
    expect(await task()).toMatchObject({ metadata_json: { retry_after: expect.any(String) } });
    expect(new Date((await task()).next_run_at).toISOString()).toBe(slot.toISOString());

    // Once it is done the slot's collection starts; the next one is two hours later, not the next day.
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await heartbeat(new Date(slot.getTime() + 61_000));
    let ops = await operations();
    expect(ops).toHaveLength(2);
    expect(ops[1].progress_json).toMatchObject({ run_kind: "slot", slot: slot.toISOString(), idempotency: { key: `information_monitoring:${await monitoringId()}:slot:${slot.toISOString()}` },
      dispatch_until: new Date(slot.getTime() + 2 * HOUR).toISOString() });
    const second = new Date((await task()).next_run_at);
    expect(second.toISOString()).toBe(new Date(slot.getTime() + 2 * HOUR).toISOString());

    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await heartbeat(new Date(second.getTime() + 1000));
    ops = await operations();
    expect(ops).toHaveLength(3);
    expect(ops[2].progress_json).toMatchObject({ slot: second.toISOString() });
    // Each slot continues from where the previous one stopped (finite recent windows, no overlap).
    const recent = (await db.pool.query("SELECT strategy_json->>'from' AS f,strategy_json->>'to' AS t FROM source_backfill_plans WHERE strategy_json->>'monitoring_purpose'='recent' ORDER BY strategy_json->>'to'")).rows;
    expect(recent.at(-1)).toMatchObject({ f: recent.at(-2)!.t, t: second.toISOString() });
    expect(new Date((await task()).next_run_at).toISOString()).toBe(new Date(second.getTime() + 2 * HOUR).toISOString());

    // Its coordinator Job is lost: the heartbeat's recovery resumes that same slot's collection, never a second one.
    await db.pool.query("UPDATE jobs SET status='failed' WHERE job_type='project_information_monitoring' AND payload_json->>'operation_id'=$1", [ops[2].id]);
    await heartbeat(new Date(second.getTime() + 2000));
    ops = await operations();
    expect(ops).toHaveLength(3);
    expect(ops[2]).toMatchObject({ status: "active", progress_json: { recovery_required: false, slot: second.toISOString() } });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM jobs WHERE job_type='project_information_monitoring' AND payload_json->>'operation_id'=$1 AND status='pending'", [ops[2].id])).rows[0].n).toBe(1);
    expect(new Date((await task()).next_run_at).toISOString()).toBe(new Date(second.getTime() + 2 * HOUR).toISOString());

    const status = await listMonitoringStatus(db.pool, config(), run.id, space, { categories: ["project_monitoring"] });
    expect(status.modelResult).toMatchObject({ ok: true, items: [{ id: await monitoringId(), state: "active", delivery: "scheduled", cadence: expect.stringMatching(/^collects /) }] });
  });

  it("collects once at a later time set in place: its own zone, a check now leaves it, then nothing is due", async () => {
    await accept({ ...dailyScope(), timezone: "Asia/Shanghai" });
    const run = await ownTurn();
    // A local time without a zone is read in the monitoring's zone (Asia/Shanghai, UTC+8), three hours or more ahead.
    const target = new Date(Math.ceil((Date.now() + 3 * HOUR) / HOUR) * HOUR);
    const local = new Date(target.getTime() + 8 * HOUR).toISOString().slice(0, 16);
    const changed = await call(run, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "once", at: local } });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed).confirmation).toBeUndefined();
    expect(data(changed).explanation).toMatch(/nothing more is due/);
    const state = await service().state(identity, project);
    expect(state.active!.config).toMatchObject({ timezone: "Asia/Shanghai", schedule: { collection: { kind: "once", at: target.toISOString(), timezone: "Asia/Shanghai" } } });
    expect(new Date((await task()).next_run_at).toISOString()).toBe(target.toISOString());
    const shown = data(await call(run, "schedule.set_status", { category: "project_monitoring", id: await monitoringId(), status: "active" }));
    expect(shown).toMatchObject({ next_run_at: target.toISOString(), upcoming: [target.toISOString()] });

    // A check now does not take or move it.
    expect(data(await call(run, "schedule.run_now", { category: "project_monitoring", id: await monitoringId() }))).toMatchObject({ run_request: { status: "started" }, next_run_at: target.toISOString() });
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);

    // Its time: one collection of that slot; afterwards nothing is due and later heartbeats collect nothing.
    await heartbeat(new Date(target.getTime() + 1000));
    const ops = await operations();
    expect(ops).toHaveLength(2);
    expect(ops[1].progress_json).toMatchObject({ run_kind: "slot", slot: target.toISOString(), dispatch_until: new Date(target.getTime() + 24 * HOUR).toISOString() });
    expect(await task()).toMatchObject({ status: "active", next_run_at: null });
    await db.pool.query("UPDATE project_operations SET status='completed' WHERE project_id=$1", [project]);
    await heartbeat(new Date(target.getTime() + 2 * 24 * HOUR));
    expect(await operations()).toHaveLength(2);
    expect(data(await call(run, "schedule.set_status", { category: "project_monitoring", id: await monitoringId(), status: "active" }))).toMatchObject({ next_run_at: null, upcoming: [] });
  });

  it("a timing change in another zone keeps a paused monitoring paused and leaves the Project's day and digest in their zone", async () => {
    const version = await accept(dailyScope());
    const run = await ownTurn();
    await service().setPaused(identity, project, version.id, true);
    const changed = await call(run, "schedule.update", { category: "project_monitoring", id: await monitoringId(),
      schedule: { kind: "calendar", times: ["08:00"], weekdays: [1, 2, 3, 4, 5], timezone: "Asia/Shanghai" } });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed).confirmation).toBeUndefined();
    expect(data(changed).explanation).toMatch(/stays paused/);
    const state = await service().state(identity, project);
    expect(state).toMatchObject({ paused: true, active: { config: { timezone: "UTC", schedule: { collection: { timezone: "Asia/Shanghai" } } } } });
    expect(await task()).toMatchObject({ status: "paused" });
    const digest = (await db.pool.query("SELECT config_json FROM automations WHERE project_id=$1 AND config_json->>'target_type'='information_digest'", [project])).rows;
    expect(digest).toHaveLength(1);
    expect(digest[0].config_json).toMatchObject({ cron: "0 7 * * *", timezone: "UTC" });

    // Resumed, it collects at 08:00 Shanghai (00:00 UTC) on weekdays only.
    await service().setPaused(identity, project, state.active!.id, false);
    const next = new Date((await task()).next_run_at);
    expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([0, 0]);
    const shanghaiDay = new Date(next.getTime() + 8 * HOUR).getUTCDay();
    expect(shanghaiDay).toBeGreaterThanOrEqual(1);
    expect(shanghaiDay).toBeLessThanOrEqual(5);
  });

  it("places a writer's draft where the Project owner can approve it, never in the writer's private chat or a Room without the owner", async () => {
    // Confirmed without automatic collection: turning it on is the owner's approval (a rule on a scheduled one is set in place).
    const version = await accept(scope());
    const writer = randomUUID();
    await seedSpaceMember(db.pool, { space, user: writer });
    await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'member','active',now(),now())", [randomUUID(), space, project, writer]);
    // The owner's own pending draft, which the writer's request supersedes only once the owner can see the new one.
    const ownerRun = await ownTurn();
    const first = data(await call(ownerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "calendar", times: ["06:00"], timezone: "Asia/Shanghai" } }));
    expect((await db.pool.query("SELECT visibility,created_by_run_id FROM proposals WHERE id=$1", [first.confirmation.proposal_id])).rows[0])
      .toMatchObject({ created_by_run_id: ownerRun.id });

    const mine = await seedCalendarRun(db.pool, { space, instructingUser: writer });
    await db.pool.query("UPDATE sessions SET project_id=$2,visibility='private' WHERE id=$1", [mine.session_id, project]).catch(() => db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [mine.session_id, project]));
    await linkProjectAgent(db.pool, { space, project, agent: mine.agent_id, user: mine.instructed_by_user_id! });
    const writerRun = (await db.pool.query<Run>("UPDATE runs SET project_id=$2,visibility='private' WHERE id=$1 RETURNING *", [mine.id, project])).rows[0]!;
    // A writer the Source's owner has not offered it to for Project monitoring drafts nothing: the Source owner is asked
    // first (ADR 0039 §2), the owner's own draft stays pending, and nothing changes.
    const shanghai = { kind: "calendar", times: ["09:00"], timezone: "Asia/Shanghai" };
    const requested = await call(writerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: shanghai });
    expect(requested.httpStatus, JSON.stringify(requested.body)).toBe(200);
    expect(data(requested).confirmation).toBeUndefined();
    expect(data(requested).explanation).toMatch(/^Nothing was drafted yet: .*Asked them first/);
    expect((await db.pool.query("SELECT owner_user_id,proposal_type,status,payload_json->>'purpose' AS purpose FROM proposals WHERE proposal_type='project_resource_request'")).rows)
      .toEqual([{ owner_user_id: owner, proposal_type: "project_resource_request", status: "pending", purpose: "project_monitoring" }]);
    expect((await proposal(first.confirmation.proposal_id)).status).toBe("pending");
    // The writer who manages that Source (they set it up) drafts it.
    await db.pool.query("UPDATE source_connections SET owner_user_id=$2 WHERE project_id=$1", [project, writer]);
    const asked = await call(writerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: shanghai });
    expect(asked.httpStatus, JSON.stringify(asked.body)).toBe(200);
    expect(data(asked).explanation).toMatch(/waits for the Project owner on the Project's proposals/);
    const id = data(asked).confirmation.proposal_id as string;
    expect((await db.pool.query("SELECT visibility,created_by_run_id,required_approver_role FROM proposals WHERE id=$1", [id])).rows[0])
      .toEqual({ visibility: "space_shared", created_by_run_id: null, required_approver_role: "owner" });
    // The owner reads it and approves it; the earlier draft was superseded by one they can decide.
    const { proposalReadSql } = await import("../src/modules/access/contentAccessSql.js");
    expect((await db.pool.query(`SELECT p.id FROM proposals p WHERE p.id=$1 AND ${proposalReadSql("$2")}`, [id, owner])).rows).toHaveLength(1);
    expect((await proposal(first.confirmation.proposal_id)).status).toBe("superseded");
    await new PgProposalApplyService(config(), createDefaultProposalApplierRegistry()).accept(id, identity);
    expect((await service().state(identity, project)).active!.config.schedule).toMatchObject({ collection: { kind: "calendar", times: ["09:00"], timezone: "Asia/Shanghai" } });
    expect((await service().state(identity, project)).active!.id).not.toBe(version.id);
  });

  it("lets any Project writer retime it in place within the approval, as the person it then runs as; widening still needs the owner", async () => {
    const version = await accept(dailyScope());
    const writer = randomUUID(), viewer = randomUUID();
    for (const [user, role] of [[writer, "member"], [viewer, "viewer"]] as const) {
      await seedSpaceMember(db.pool, { space, user });
      await db.pool.query("INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,$5,'active',now(),now())", [randomUUID(), space, project, user, role]);
    }
    const turn = async (user: string) => {
      const seeded = await seedCalendarRun(db.pool, { space, instructingUser: user });
      await db.pool.query("UPDATE sessions SET project_id=$2 WHERE id=$1", [seeded.session_id, project]);
      await linkProjectAgent(db.pool, { space, project, agent: seeded.agent_id, user: seeded.instructed_by_user_id! });
      return (await db.pool.query<Run>("UPDATE runs SET project_id=$2 WHERE id=$1 RETURNING *", [seeded.id, project])).rows[0]!;
    };
    const writerRun = await turn(writer);
    // Until the Source's owner offers it for Project monitoring, a writer cannot become the person it runs as: the
    // change goes to them as a request and nothing changes.
    const asked = await call(writerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "interval", every_minutes: 45 } });
    expect(data(asked)).toMatchObject({ explanation: expect.stringMatching(/^Waiting for the Source owner: nothing changed yet/), owner_request: { status: "pending" } });
    expect((await service().state(identity, project)).active!.id).toBe(version.id);
    await offerSource();
    // Within the offer, a writer who neither owns the Project nor its Source changes it at once; nothing is drafted.
    const changed = await call(writerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "interval", every_minutes: 45 } });
    expect(changed.httpStatus, JSON.stringify(changed.body)).toBe(200);
    expect(data(changed)).toMatchObject({ status: "active", explanation: expect.stringMatching(/^Changed in place/) });
    expect((await db.pool.query("SELECT count(*)::int AS n FROM proposals WHERE project_id=$1 AND status='pending' AND proposal_type<>'project_resource_request'", [project])).rows[0].n).toBe(0);
    const active = (await service().state(identity, project)).active!;
    expect(active).toMatchObject({ rule_id: version.rule_id, backfill_plan_id: version.backfill_plan_id, config: { daily: version.config.daily, batch: version.config.batch } });
    // Audit and responsibility: the version records the writer, and the scheduled collections run as them.
    expect((await db.pool.query("SELECT created_by_user_id FROM project_information_monitoring_versions WHERE id=$1", [active.id])).rows[0]).toEqual({ created_by_user_id: writer });
    expect((await db.pool.query("SELECT user_id FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND metadata_json->>'project_id'=$1", [project])).rows[0]).toEqual({ user_id: writer });
    // A viewer changes nothing.
    const viewerRun = await turn(viewer);
    expect(await call(viewerRun, "schedule.update", { category: "project_monitoring", id: await monitoringId(), schedule: { kind: "interval", every_minutes: 30 } }))
      .toMatchObject({ httpStatus: 409, body: { error: { metadata: { code: "schedule_not_permitted" } } } });
    // The direct command applies the same rule: a larger recent window or a new digest time stays the owner's approval.
    const writerIdentity = { spaceId: space, userId: writer };
    const schedule = active.config.schedule!;
    await expect(service().details(writerIdentity, project, { expected_version_id: active.id, schedule: { ...schedule, recent_window_candidates: schedule.recent_window_candidates + 1 } }))
      .rejects.toMatchObject({ statusCode: 422 });
    await expect(service().details(writerIdentity, project, { expected_version_id: active.id, schedule: { ...schedule, digest_time: "06:00" } }))
      .rejects.toMatchObject({ statusCode: 422 });
    await expect(service().details(writerIdentity, project, { expected_version_id: active.id, daily: { ...active.config.daily, model_runs: active.config.daily.model_runs + 1 } }))
      .rejects.toMatchObject({ statusCode: 422 });
    await expect(service().details({ spaceId: space, userId: viewer }, project, { expected_version_id: active.id, schedule: { ...schedule, collection: { kind: "interval", every_minutes: 30 } } }))
      .rejects.toMatchObject({ statusCode: 403 });
    // A pause hands nothing over; the owner resuming it runs it as themselves from then on.
    await service().setPaused(identity, project, active.id, true);
    expect((await task())).toMatchObject({ status: "paused" });
    await service().setPaused(identity, project, active.id, false);
    expect((await db.pool.query("SELECT user_id FROM scheduler_tasks WHERE task_type='project_information_monitoring' AND metadata_json->>'project_id'=$1", [project])).rows[0]).toEqual({ user_id: owner });
    // The writer retimes it again, then leaves the Project: the next slot is refused as theirs, not run on their authority.
    await service().details(writerIdentity, project, { expected_version_id: active.id, schedule: { ...schedule, collection: { kind: "interval", every_minutes: 60 } } });
    await db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [project, writer]);
    const due = new Date((await task()).next_run_at);
    await heartbeat(new Date(due.getTime() + 1000));
    expect(await operations()).toHaveLength(0);
    expect(await task()).toMatchObject({ metadata_json: { blocked_reason: "permission_changed" } });
  });

  it("never turns on automatic collection in place: an unscheduled monitoring's first rule is the owner's approval", async () => {
    const version = await accept(scope());
    await expect(service().details(identity, project, { expected_version_id: version.id, schedule: { collection: { kind: "interval", every_minutes: 60 }, digest_time: "07:00", recent_window_candidates: 10 } }))
      .rejects.toMatchObject({ statusCode: 409 });
  });

  it("resumes on the next slot from now, never collecting a slot whose window closed while paused", async () => {
    const version = await accept(dailyScope());
    await service().setPaused(identity, project, version.id, true);
    // Paused across its due slot and past that day's 23:45 stop: the stored slot's window has closed.
    const past = new Date(Date.now() - 26 * HOUR).toISOString();
    await db.pool.query("UPDATE scheduler_tasks SET next_run_at=$2 WHERE task_type='project_information_monitoring' AND metadata_json->>'project_id'=$1", [project, past]);
    await service().setPaused(identity, project, version.id, false);
    const resumed = await task();
    expect(resumed.status).toBe("active");
    const next = new Date(resumed.next_run_at);
    expect(next.getTime()).toBeGreaterThan(Date.now());
    expect([next.getUTCHours(), next.getUTCMinutes()]).toEqual([22, 0]);
    await heartbeat(new Date());
    expect(await operations()).toHaveLength(0);
    // A slot still ahead is kept as it was.
    await service().setPaused(identity, project, version.id, true);
    await service().setPaused(identity, project, version.id, false);
    expect(new Date((await task()).next_run_at).toISOString()).toBe(next.toISOString());
  });
});
