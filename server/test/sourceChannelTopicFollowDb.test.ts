import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { readFollows, readItems } from "../src/modules/informationCenter/readModel.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { SourceGoalService } from "../src/modules/sources/goals/service.js";
import { enqueueDueSourceGoals } from "../src/modules/sources/goals/worker.js";
import { retireLegacyChannelSchedules, syncChannelCollectionSchedule } from "../src/modules/sources/sourceConnectionScheduler.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedArxivSourceChain } from "./support/researchSeeds.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real PostgreSQL, isolated rows only (no real instance, migration or model): Channel topics after the stock migration
// are collected only under their owner's live authority, keep a stopped schedule stopped, and read their Channel's
// own collected items and scans as their results and state.

const db = useTestDatabase(import.meta.filename, { max: 10 });
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
let space: string, owner: string, writer: string, other: string, project: string, connection: string;
let ch: { a: string; b: string };
const goals = () => new SourceGoalService(db.pool, config(), { async execute() { throw new Error("no collection is authorized here"); } });
const past = () => new Date(Date.now() - 3_600_000).toISOString();

async function legacyRow(channel: string, status: string, nextRunAt: string | null) {
  await db.pool.query(
    `INSERT INTO scheduler_tasks(id, task_type, task_key, scope_type, scope_id, space_id, user_id, status, next_run_at, metadata_json, created_at, updated_at)
     VALUES ($1, 'source_channel_scan', $2, 'space', $3, $3, $4, $5, $6, '{}'::jsonb, now(), now())`,
    [randomUUID(), channel, space, owner, status, nextRunAt],
  );
}
const topic = async (channel: string) => (await db.pool.query(
  `SELECT g.id, g.status, g.owner_user_id, g.compatibility_json, t.status AS tick_status, t.next_run_at, t.metadata_json AS tick
     FROM source_goals g LEFT JOIN scheduler_tasks t ON t.task_type='source_goal_tick' AND t.task_key=g.id WHERE g.legacy_channel_id=$1`, [channel])).rows[0];
const jobs = async (channel: string) => (await db.pool.query(
  `SELECT id, status FROM extraction_jobs WHERE metadata_json->>'source_channel_id'=$1 ORDER BY created_at`, [channel])).rows;
const makeDue = (goalId: string) => db.pool.query(`UPDATE scheduler_tasks SET next_run_at=now() - interval '1 minute' WHERE task_type='source_goal_tick' AND task_key=$1`, [goalId]);

async function seed(sourceOwner: () => string, inProject: boolean) {
  await resetTables(db.pool, ["spaces", "users", "source_providers", "source_connectors"], { cascade: true });
  space = randomUUID(); owner = randomUUID(); writer = randomUUID(); other = randomUUID(); project = randomUUID(); connection = randomUUID();
  ch = { a: randomUUID(), b: randomUUID() };
  await seedSpaceOwnerProject(db.pool, { space, owner, project });
  await seedSpaceMember(db.pool, { space, user: writer });
  await seedSpaceMember(db.pool, { space, user: other });
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), space, project, writer]);
  await seedArxivSourceChain(db.pool, { connector: randomUUID(), connection, space, owner: sourceOwner(), now: new Date().toISOString(),
    channel: [{ id: ch.a, fingerprint: "fp-a" }, { id: ch.b, fingerprint: "fp-b" }] });
  if (inProject) await db.pool.query(`UPDATE source_connections SET project_id=$2 WHERE id=$1`, [connection, project]);
  await legacyRow(ch.a, "active", past());
  await legacyRow(ch.b, "active", past());
}

describe("a due Channel topic is collected only under its owner's live authority", () => {
  beforeEach(async () => {
    if (!db.available) return;
    // A Project topic of a Project writer who is an ordinary Space member, so each authority can be taken away alone.
    await seed(() => writer, true);
    await retireLegacyChannelSchedules(db.pool, 25);
  });

  it("queues the normal case once, and a topic refused in the same pass blocks nothing else", async () => {
    if (!db.available) return;
    const a = await topic(ch.a), b = await topic(ch.b);
    expect(a).toMatchObject({ owner_user_id: writer, status: "running", tick_status: "active" });
    // B's Source is no longer its owner's (ownership drift on that topic only): refused; A in the same Project cohort is queued.
    await db.pool.query(`UPDATE source_goals SET owner_user_id=$2 WHERE id=$1`, [b.id, owner]);
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([expect.objectContaining({ status: "pending" })]);
    expect(await jobs(ch.b)).toEqual([]);
    const blocked = await topic(ch.b);
    expect(blocked.tick).toMatchObject({ blocked_reason: "source_authority_revoked" });
    expect(Date.parse(blocked.next_run_at)).toBeGreaterThan(Date.now());
    expect((await topic(ch.a)).tick).toMatchObject({ blocked_reason: null });
  });

  for (const [name, revoke] of [
    ["leaving the Space", () => db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`, [space, writer])],
    ["losing Project write", () => db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [project, writer])],
    ["the Source passing to another owner", () => db.pool.query(`UPDATE source_connections SET owner_user_id=$2 WHERE id=$1`, [connection, owner])],
    ["the Source leaving the topic's Project", () => db.pool.query(`UPDATE source_connections SET project_id=NULL WHERE id=$1`, [connection])],
  ] as const) {
    it(`queues no scan after ${name}, records why and keeps checking at the next slot`, async () => {
      if (!db.available) return;
      await revoke();
      await enqueueDueSourceGoals(db.pool, config());
      for (const channel of [ch.a, ch.b]) {
        expect(await jobs(channel)).toEqual([]);
        const t = await topic(channel);
        expect(t).toMatchObject({ status: "running", tick_status: "active", tick: expect.objectContaining({ blocked_reason: "source_authority_revoked" }) });
        expect(Date.parse(t.next_run_at)).toBeGreaterThan(Date.now());
      }
      // A later pass at a due slot re-checks rather than replaying the refusal or the queue.
      await makeDue((await topic(ch.a)).id);
      await enqueueDueSourceGoals(db.pool, config());
      expect(await jobs(ch.a)).toEqual([]);
    });
  }

  it("lists a Channel topic under its Source in All Sources, and excluding that Source stops only this topic", async () => {
    if (!db.available) return;
    const { readSources } = await import("../src/modules/informationCenter/sourcesRead.js");
    const a = await topic(ch.a), b = await topic(ch.b);
    let source = (await readSources(db.pool, writer)).sources.find(s => s.source_connection_id === connection)!;
    expect(source.used).toBe(true);
    expect(source.follows.map(f => [f.goal_id, f.collector, f.project_id, f.binding_status]).sort()).toEqual([[a.id, "channel", project, "active"], [b.id, "channel", project, "active"]].sort());
    expect(source.stats.next_check_at).not.toBeNull();
    // Queued scans show as collecting; a failed scan shows its error.
    await enqueueDueSourceGoals(db.pool, config());
    source = (await readSources(db.pool, writer)).sources.find(s => s.source_connection_id === connection)!;
    expect(source.state).toBe("collecting");
    await db.pool.query(`UPDATE extraction_jobs SET status='failed',error_code='source_network_failed',completed_at=now() WHERE metadata_json->>'source_channel_id'=$1`, [ch.a]);
    await db.pool.query(`DELETE FROM extraction_jobs WHERE metadata_json->>'source_channel_id'=$1`, [ch.b]);
    source = (await readSources(db.pool, writer)).sources.find(s => s.source_connection_id === connection)!;
    expect(source.follows.find(f => f.goal_id === a.id)).toMatchObject({ health: "failing", error: "source_network_failed" });
    // The topic's manager excludes its Source for topic A only: A's due slot queues nothing, B still collects.
    const { setGoalSourcePreference } = await import("../src/modules/sources/goals/sourcePreferences.js");
    const goalA = (await db.pool.query(`SELECT * FROM source_goals WHERE id=$1`, [a.id])).rows[0];
    await setGoalSourcePreference(db.pool, { spaceId: space, userId: writer }, goalA, { source_connection_id: connection, preference: "excluded", expected_change_id: null });
    await makeDue(a.id); await makeDue(b.id);
    await db.pool.query(`DELETE FROM extraction_jobs WHERE metadata_json->>'source_channel_id'=ANY($1::varchar[])`, [[ch.a, ch.b]]);
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([]);
    expect(await jobs(ch.b)).toEqual([expect.objectContaining({ status: "pending" })]);
    expect((await topic(ch.a)).tick).toMatchObject({ blocked_reason: "source_goal_source_excluded" });
    const state = (await goals().read({ spaceId: space, userId: writer }, a.id)).goal.follow_state;
    expect(state).toMatchObject({ phase: "stopped", blocked_reason: "source_goal_source_excluded", sources: [expect.objectContaining({ health: "stopped", error: "source_goal_source_excluded" })] });
    // A manual Check of the excluded topic is refused the same way.
    const { requestGoalCheck } = await import("../src/modules/sources/goals/collectionQueue.js");
    await expect(requestGoalCheck(db.pool, config(), { spaceId: space, userId: writer }, a.id, { expected_version_id: null })).rejects.toMatchObject({ statusCode: 409 });
    source = (await readSources(db.pool, writer)).sources.find(s => s.source_connection_id === connection)!;
    expect(source.follows.find(f => f.goal_id === a.id)).toMatchObject({ preference: "excluded", preference_by: "person" });
    expect(source.used).toBe(true);
  });

  it("collects again once the authority is back", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [project, writer]);
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([]);
    await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [project, writer]);
    await makeDue((await topic(ch.a)).id);
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([expect.objectContaining({ status: "pending" })]);
    expect((await topic(ch.a)).tick).toMatchObject({ blocked_reason: null });
  });
});

describe("a stopped schedule is never started by the migration or a later sync", () => {
  beforeEach(async () => {
    if (!db.available) return;
    await seed(() => owner, false);
  });

  it("holds a retired row paused on an active Channel, and a topic already paused there, until the owner resumes it", async () => {
    if (!db.available) return;
    // `a`: the retired row was stopped while the Channel stayed active (the old scheduler never collected it).
    await db.pool.query(`UPDATE scheduler_tasks SET status='paused', next_run_at=NULL WHERE task_type='source_channel_scan' AND task_key=$1`, [ch.a]);
    // `b`: its topic was already paused while the Channel and its row are active and due.
    const paused = randomUUID();
    await db.pool.query(`INSERT INTO source_goals(id, space_id, owner_user_id, intent_json, budget_json, status, legacy_channel_id, compatibility_json)
      VALUES ($1,$2,$3,'{"intent":"Old"}','{}','paused',$4,'{"scheduler_owner":"legacy"}')`, [paused, space, owner, ch.b]);
    expect(await retireLegacyChannelSchedules(db.pool, 25)).toBe(2);

    const a = await topic(ch.a), b = await topic(ch.b);
    expect(a).toMatchObject({ status: "paused", tick_status: "paused", next_run_at: null, compatibility_json: expect.objectContaining({ schedule_hold: expect.objectContaining({ reason: "legacy_schedule_paused" }) }) });
    expect(b).toMatchObject({ id: paused, status: "paused", tick_status: "paused", next_run_at: null, compatibility_json: expect.objectContaining({ schedule_hold: expect.objectContaining({ reason: "topic_paused" }) }) });
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([]);
    expect(await jobs(ch.b)).toEqual([]);

    // An edit of the Channel (rule, name) syncs without resuming: still held.
    await syncChannelCollectionSchedule(db.pool, ch.a, { nextRunAt: past() });
    expect(await topic(ch.a)).toMatchObject({ status: "paused", tick_status: "paused", next_run_at: null });
    await enqueueDueSourceGoals(db.pool, config());
    expect(await jobs(ch.a)).toEqual([]);

    // The view says why it is stopped.
    const list = (await goals().list({ spaceId: space, userId: owner })).goals;
    expect(list.find((g) => g.id === a.id)?.follow_state).toMatchObject({ intent: "paused", phase: "stopped", blocked_reason: "legacy_schedule_paused" });

    // Only the owner's explicit resume starts it, at the Channel rule's next slot.
    await goals().resume({ spaceId: space, userId: owner }, a.id, "legacy");
    const resumed = await topic(ch.a);
    expect(resumed).toMatchObject({ status: "running", tick_status: "active" });
    expect(resumed.compatibility_json.schedule_hold).toBeUndefined();
    expect(Date.parse(resumed.next_run_at)).toBeGreaterThan(Date.now());
  });

  it("pausing the Channel releases the hold (the two agree again); a plain resume of the Channel then collects", async () => {
    if (!db.available) return;
    await db.pool.query(`UPDATE scheduler_tasks SET status='paused', next_run_at=NULL WHERE task_type='source_channel_scan' AND task_key=$1`, [ch.a]);
    await retireLegacyChannelSchedules(db.pool, 25);
    await db.pool.query(`UPDATE source_channels SET status='paused' WHERE id=$1`, [ch.a]);
    await syncChannelCollectionSchedule(db.pool, ch.a);
    expect((await topic(ch.a)).compatibility_json.schedule_hold).toBeUndefined();
    await db.pool.query(`UPDATE source_channels SET status='active' WHERE id=$1`, [ch.a]);
    await syncChannelCollectionSchedule(db.pool, ch.a, { resume: true });
    expect(await topic(ch.a)).toMatchObject({ status: "running", tick_status: "active" });
  });
});

describe("a Channel topic reads its own Channel's results and scans", () => {
  const items: Record<string, string[]> = {};
  async function collected(channel: string, title: string, at: string) {
    const id = randomUUID();
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,owner_user_id,visibility,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,'space_shared',$4,'feed_entry',$5,$6,$6,'h0','arxiv.test',$7,$7,$7,'excerpt_saved','summary_only',$5,'{}'::jsonb,$7,$7)`,
      [id, space, owner, connection, title, `https://arxiv.test/${id}`, at]);
    await db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',$5,$5,$5)`, [randomUUID(), space, channel, id, at]);
    (items[channel] ??= []).push(id);
    return id;
  }
  async function scan(channel: string, status: string, startedAt: string, completedAt: string | null, error: string | null = null) {
    await db.pool.query(`INSERT INTO extraction_jobs(id, space_id, connection_id, job_type, status, started_at, completed_at, error_code, metadata_json, created_at)
      VALUES ($1,$2,$3,'connection_scan',$4,$5,$6,$7,$8::jsonb,$5)`, [randomUUID(), space, connection, status, startedAt, completedAt, error, JSON.stringify({ source_channel_id: channel })]);
  }
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const follow = async (channel: string, user = owner) => {
    const id = (await topic(channel)).id;
    return (await goals().list({ spaceId: space, userId: user })).goals.find((g) => g.id === id)?.follow_state;
  };

  beforeEach(async () => {
    if (!db.available) return;
    for (const key of Object.keys(items)) delete items[key];
    await seed(() => owner, false);
    for (const channel of [ch.a, ch.b]) await db.pool.query(
      `INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,library_enabled,digest_enabled,created_at,updated_at) VALUES ($1,$2,$3,$4,'subscribed',true,true,now() - interval '1 day',now())`,
      [randomUUID(), space, channel, owner]);
    await retireLegacyChannelSchedules(db.pool, 25);
    await collected(ch.a, "History of A", ago(600));
    await collected(ch.b, "Only B", ago(600));
  });

  it("is never left preparing: never checked, then checking, new items, no new items, failed, paused", async () => {
    if (!db.available) return;
    const first = await follow(ch.a);
    expect(first).toMatchObject({ intent: "following", phase: "scheduled", health: "unknown",
      sources: [{ binding_id: ch.a, source_connection_id: connection, status: "active", health: "ok", error: null, attention: null }],
      results: { items_total: 1, unjudged_total: 1, important_total: 0, unknown_freshness_total: 1, last_outcome: "never" } });
    expect(first!.results.next_check_at).toBe(new Date((await topic(ch.a)).next_run_at).toISOString());

    await scan(ch.a, "pending", ago(1), null);
    expect(await follow(ch.a)).toMatchObject({ phase: "checking", collections: { queued: 1, running: 0 } });
    await db.pool.query(`DELETE FROM extraction_jobs`);

    const [t30, t25, t20, t10, t9, t5, t4] = [30, 25, 20, 10, 9, 5, 4].map(ago);
    await scan(ch.a, "succeeded", t30!, t20!);
    await collected(ch.a, "New in A", t25!);
    expect(await follow(ch.a)).toMatchObject({ phase: "scheduled", health: "ok", results: { items_total: 2, last_outcome: "new_items", last_new_items: 1, last_success_at: t20 } });

    await scan(ch.a, "succeeded", t10!, t9!);
    expect(await follow(ch.a)).toMatchObject({ results: { last_outcome: "no_new", last_new_items: 0, last_checked_at: t9 } });

    await scan(ch.a, "failed", t5!, t4!, "provider_unavailable");
    expect(await follow(ch.a)).toMatchObject({ phase: "scheduled", health: "failing", sources: [expect.objectContaining({ health: "failing", error: "provider_unavailable" })],
      results: { last_outcome: "failed", last_checked_at: t4, last_success_at: t9 } });

    // A refused due slot is shown until a later scan passes the same gates.
    await db.pool.query(`UPDATE scheduler_tasks SET last_run_at=$2, metadata_json=metadata_json||'{"blocked_reason":"source_authority_revoked"}' WHERE task_type='source_goal_tick' AND task_key=$1`, [(await topic(ch.a)).id, ago(2)]);
    expect(await follow(ch.a)).toMatchObject({ phase: "waiting_for_permission", health: "needs_permission", blocked_reason: "source_authority_revoked",
      sources: [expect.objectContaining({ health: "needs_permission", attention: "access", resolvable_by: "you" })] });
    await scan(ch.a, "succeeded", ago(1), ago(0.5));
    expect(await follow(ch.a)).toMatchObject({ phase: "scheduled", blocked_reason: null });

    await goals().stop({ spaceId: space, userId: owner }, (await topic(ch.a)).id);
    expect(await follow(ch.a)).toMatchObject({ intent: "paused", phase: "stopped", blocked_reason: null, results: { next_check_at: null } });
  });

  it("shows each Channel's own items in My follows, the Information Center and Reading by topic, and only to its readers", async () => {
    if (!db.available) return;
    const a = (await topic(ch.a)).id, b = (await topic(ch.b)).id;
    const myFollows = (await readFollows(db.pool, config(), owner)).follows;
    expect(myFollows.find((f) => f.goal_id === a)).toMatchObject({ title: "arXiv — Monitor", sources: [expect.objectContaining({ source_connection_id: connection, name: "arXiv" })],
      follow_state: expect.objectContaining({ phase: "scheduled", results: expect.objectContaining({ items_total: 1 }) }) });

    const all = await readItems(db.pool, config(), owner, { view: "all" });
    expect(all.items.map((i) => i.provenance.map((p) => [p.goal_id, p.source_item_id])).flat()).toEqual(expect.arrayContaining([[a, items[ch.a]![0]], [b, items[ch.b]![0]]]));
    const onlyA = await readItems(db.pool, config(), owner, { view: "all", goal_id: a });
    expect(onlyA.items.flatMap((i) => i.provenance.map((p) => p.source_item_id))).toEqual(items[ch.a]);
    // No judgment is made up for collected material: nothing is recommended on its own.
    expect(onlyA.items[0]).toMatchObject({ recommended: false, external_model_allowed: true, provenance: [expect.objectContaining({ selection_status: "unjudged", delivery_kind: "unknown_freshness" })] });
    expect((await readItems(db.pool, config(), owner, { view: "recommended", goal_id: a })).items).toEqual([]);

    const reading = await new ReadingService(db.pool).list({ spaceId: space, userId: owner }, { view: "all", limit: 30, topic: a });
    expect(reading.items.map((i) => i.source_item_id)).toEqual(items[ch.a]);
    expect(reading.items[0]!.topics).toEqual([expect.objectContaining({ goal_id: a, selection_status: "unjudged" })]);

    // Another member the Source's consent does not admit reads neither the topic nor its material.
    expect((await readItems(db.pool, config(), other, { view: "all" })).items).toEqual([]);
    // The Source passing to another owner withdraws the topic's results with it.
    await db.pool.query(`UPDATE source_connections SET owner_user_id=$2 WHERE id=$1`, [connection, other]);
    expect((await readItems(db.pool, config(), owner, { view: "all", goal_id: a })).items).toEqual([]);
    expect((await readFollows(db.pool, config(), owner)).follows.find((f) => f.goal_id === a)).toBeUndefined();
  });
});
