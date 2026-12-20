import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { findLegacyGoal } from "../src/modules/sources/goals/compatibility.js";
import { SourceGoalService } from "../src/modules/sources/goals/service.js";
import { enqueueDueSourceGoals } from "../src/modules/sources/goals/worker.js";
import { retireLegacyChannelSchedules } from "../src/modules/sources/sourceConnectionScheduler.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real PostgreSQL: retired per-Channel scan schedules (`source_channel_scan`, as the old code wrote them) are taken over
// by Channel topics in the one collection scheduler. Isolated rows only; no real instance is migrated.

const db = useTestDatabase(import.meta.filename, { max: 10 });
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
let space: string, owner: string, other: string, connection: string;
const ch = { due: randomUUID(), paused: randomUUID(), manual: randomUUID(), future: randomUUID(), owned: randomUUID(), inflight: randomUUID() };
const identity = () => ({ spaceId: space, userId: owner });
const goals = () => new SourceGoalService(db.pool, config(), { async execute() { throw new Error("no collection is authorized here"); } });
const past = new Date(Date.now() - 3_600_000).toISOString();
const future = new Date(Date.now() + 6 * 3_600_000).toISOString();
const lastRun = new Date(Date.now() - 86_400_000).toISOString();

async function legacyRow(channel: string, status: string, nextRunAt: string | null, metadata: object = {}) {
  await db.pool.query(
    `INSERT INTO scheduler_tasks(id, task_type, task_key, scope_type, scope_id, space_id, user_id, status, next_run_at, last_run_at, metadata_json, created_at, updated_at)
     VALUES ($1, 'source_channel_scan', $2, 'space', $3, $3, $4, $5, $6, $7, $8::jsonb, now(), now())`,
    [randomUUID(), channel, space, owner, status, nextRunAt, lastRun, JSON.stringify(metadata)],
  );
}
const row = async (channel: string) => (await db.pool.query(
  `SELECT status, next_run_at, last_run_at, metadata_json FROM scheduler_tasks WHERE task_type='source_channel_scan' AND task_key=$1`, [channel])).rows[0];
const topic = async (channel: string) => (await db.pool.query(
  `SELECT g.id, g.status, g.agent_id, g.runtime_profile_id, g.active_version_id, g.compatibility_json, t.status AS tick_status, t.next_run_at, t.last_run_at
     FROM source_goals g LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id
    WHERE g.legacy_channel_id=$1`, [channel])).rows[0];
const jobs = async (channel: string) => (await db.pool.query(
  `SELECT id, status, metadata_json->>'created_by' AS created_by FROM extraction_jobs WHERE metadata_json->>'source_channel_id'=$1 ORDER BY created_at`, [channel])).rows;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); other = randomUUID(); connection = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project: randomUUID() });
  await seedSpaceMember(db.pool, { space, user: other });
  await seedArxivSourceChain(db.pool, {
    connector: randomUUID(), connection, space, owner, now: new Date().toISOString(),
    channel: Object.values(ch).map((id, i) => ({ id, fingerprint: `fp-${i}` })),
  });
  await db.pool.query(`UPDATE source_channels SET status='paused' WHERE id=$1`, [ch.paused]);
  await db.pool.query(`UPDATE source_channels SET fetch_frequency='manual' WHERE id=$1`, [ch.manual]);
  await legacyRow(ch.due, "active", past);
  await legacyRow(ch.paused, "paused", null);
  await legacyRow(ch.manual, "active", null);
  await legacyRow(ch.future, "active", future, { cursor: { last_published_at: "2026-11-01T00:00:00.000Z" }, watermark: { value: "2026-11-01T00:00:00.000Z" } });
  await legacyRow(ch.owned, "paused", null, { transfer: "kept" });
  await legacyRow(ch.inflight, "active", past);
  // A confirmed plan owns `owned`: its row belongs to that plan's takeover snapshot.
  const goal = randomUUID(), version = randomUUID();
  await db.pool.query(`INSERT INTO source_goals(id, space_id, owner_user_id, intent_json, budget_json, status, compatibility_json) VALUES ($1,$2,$3,'{"intent":"Plan"}','{}','running','{"scheduler_owner":"goal"}')`, [goal, space, owner]);
  await db.pool.query(`INSERT INTO source_goal_bindings(id, space_id, goal_id, source_connection_id, spec_json) VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [randomUUID(), space, goal, connection, JSON.stringify({ source_channel_id: ch.owned })]);
  await db.pool.query(`INSERT INTO source_goal_versions(id, space_id, goal_id, revision, plan_json, created_by_user_id) VALUES ($1,$2,$3,1,'{}'::jsonb,$4)`, [version, space, goal, owner]);
  await db.pool.query(`UPDATE source_goals SET active_version_id=$2, current_version_id=$2 WHERE id=$1`, [goal, version]);
  // An old scan of `inflight` is still running when the migration happens.
  await db.pool.query(`INSERT INTO extraction_jobs(id, space_id, connection_id, job_type, status, metadata_json, created_at) VALUES ($1,$2,$3,'connection_scan','running',$4::jsonb,now())`,
    [randomUUID(), space, connection, JSON.stringify({ source_channel_id: ch.inflight, created_by: "scheduler" })]);
});

describe("migrating retired per-Channel scan schedules to Channel topics", () => {
  it("keeps status, due time, last run and cursor, binds no Agent, and leaves manual and plan-owned Channels alone", async () => {
    if (!db.available) return;
    const ownedBefore = await row(ch.owned);
    expect(await retireLegacyChannelSchedules(db.pool, 25)).toBe(5);

    const due = await topic(ch.due);
    expect(due).toMatchObject({ status: "running", tick_status: "active", agent_id: null, runtime_profile_id: null, active_version_id: null });
    expect(due.compatibility_json).toMatchObject({ scheduler_owner: "legacy", collector: "channel", channel_label: "arXiv — Monitor", migrated_schedule: { status: "active" } });
    // Listed under the Source and Monitor names, not as an untitled topic.
    expect((await goals().read(identity(), due.id)).goal.display).toMatchObject({ version_id: null, title: "arXiv — Monitor" });
    expect(due.next_run_at.toISOString()).toBe(past);
    expect(due.last_run_at.toISOString()).toBe(lastRun);

    const fut = await topic(ch.future);
    expect(fut.next_run_at.toISOString()).toBe(future);
    expect(await row(ch.future)).toMatchObject({
      status: "archived", next_run_at: null,
      metadata_json: expect.objectContaining({ cursor: { last_published_at: "2026-11-01T00:00:00.000Z" }, watermark: { value: "2026-11-01T00:00:00.000Z" }, retired_schedule: expect.any(Object) }),
    });
    expect((await row(ch.future)).last_run_at.toISOString()).toBe(lastRun);

    // A paused Channel stays paused with nothing due.
    expect(await topic(ch.paused)).toMatchObject({ status: "paused", tick_status: "paused", next_run_at: null, agent_id: null });
    // A manual Channel is collected only when asked: no topic, its row is scan state only.
    expect(await topic(ch.manual)).toBeUndefined();
    expect(await row(ch.manual)).toMatchObject({ status: "archived", next_run_at: null });
    // A Channel a confirmed plan owns is untouched.
    expect(await topic(ch.owned)).toBeUndefined();
    expect(await row(ch.owned)).toEqual(ownedBefore);
  });

  it("replays as a no-op, queues each due Channel once under concurrent passes, and never starts a paused one", async () => {
    if (!db.available) return;
    await Promise.all(Array.from({ length: 4 }, () => enqueueDueSourceGoals(db.pool, config())));
    expect(await retireLegacyChannelSchedules(db.pool, 25)).toBe(0);
    const before = (await db.pool.query(`SELECT to_jsonb(g) AS row FROM source_goals g ORDER BY id`)).rows;
    await Promise.all(Array.from({ length: 4 }, () => enqueueDueSourceGoals(db.pool, config())));
    expect((await db.pool.query(`SELECT to_jsonb(g) AS row FROM source_goals g ORDER BY id`)).rows.map((r) => r.row.id)).toEqual(before.map((r) => r.row.id));

    expect(await jobs(ch.due)).toEqual([expect.objectContaining({ status: "pending", created_by: "source_goal_schedule" })]);
    expect(Date.parse((await topic(ch.due)).next_run_at)).toBeGreaterThan(Date.now());
    // The old scan still running is the slot's collection: no second scan.
    expect(await jobs(ch.inflight)).toEqual([expect.objectContaining({ status: "running", created_by: "scheduler" })]);
    for (const channel of [ch.paused, ch.manual, ch.future, ch.owned]) expect(await jobs(channel)).toEqual([]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM source_goals WHERE agent_id IS NOT NULL`)).rows[0].n).toBe(0);
  });

  it("resumes a paused Channel only by its owner, at its next slot rather than at once; other members cannot see or manage it", async () => {
    if (!db.available) return;
    await retireLegacyChannelSchedules(db.pool, 25);
    const paused = await topic(ch.paused);
    const stranger = { spaceId: space, userId: other };
    await expect(findLegacyGoal(db.pool, config(), stranger, ch.paused)).rejects.toMatchObject({ statusCode: 404 });
    await expect(goals().resume(stranger, paused.id, "legacy")).rejects.toMatchObject({ statusCode: 404 });
    await expect(goals().stop(stranger, (await topic(ch.due)).id)).rejects.toMatchObject({ statusCode: 404 });
    expect(await topic(ch.paused)).toMatchObject({ status: "paused", tick_status: "paused" });

    expect(await findLegacyGoal(db.pool, config(), identity(), ch.paused)).toEqual({ goal_id: paused.id });
    await goals().resume(identity(), paused.id, "legacy");
    const resumed = await topic(ch.paused);
    expect(resumed).toMatchObject({ status: "running", tick_status: "active", agent_id: null });
    expect(Date.parse(resumed.next_run_at)).toBeGreaterThan(Date.now());
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.paused)).toEqual([]);

    // Pausing it again stops the clock; nothing is queued while paused, even when its old time passes.
    await goals().stop(identity(), paused.id);
    expect(await topic(ch.paused)).toMatchObject({ status: "paused", tick_status: "paused", next_run_at: null });
    expect((await db.pool.query(`SELECT status FROM source_channels WHERE id=$1`, [ch.paused])).rows[0].status).toBe("paused");
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.paused)).toEqual([]);
  });

  it("a scan finishing before the migration keeps the row's due time for the migration", async () => {
    if (!db.available) return;
    const { recordChannelScanState } = await import("../src/modules/sources/sourceConnectionScheduler.js");
    await recordChannelScanState(db.pool, { channel: { id: ch.due, space_id: space, owner_user_id: owner }, lastRunAt: new Date().toISOString(), cursor: { page: 2 } });
    expect(await row(ch.due)).toMatchObject({ status: "active" });
    expect((await row(ch.due)).next_run_at.toISOString()).toBe(past);
    await retireLegacyChannelSchedules(db.pool, 25);
    expect((await topic(ch.due)).next_run_at.toISOString()).toBe(past);
    expect(await row(ch.due)).toMatchObject({ status: "archived", next_run_at: null, metadata_json: expect.objectContaining({ cursor: { page: 2 } }) });
  });
});
