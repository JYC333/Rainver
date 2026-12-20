import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { resetTables } from "./support/resetTables.js";
import { SourceItemUserStateStore } from "../src/modules/sources/readingState.js";
import { useTestDatabase } from "./support/testDatabase.js";

// Real-Postgres coverage for personal recommendation preferences: two people reading the same Project topics get
// different, explained Recommended orders from their own reading, stars, feedback and settings; ignoring needs recorded
// showings; preferences are owner-only, follow current permission, and a reset is not rebuilt from earlier reading.
// All results, the Recommended set itself and the stored material are never changed by any of it.

const TEAM = "1e000000-0000-4000-8000-000000000001";
const PROJECT = "1e000000-0000-4000-8000-000000000002";
const OWNER = "1e000000-0000-4000-8000-000000000003";
const MEMBER = "1e000000-0000-4000-8000-000000000004";
const OWNER_HOME = "1e000000-0000-4000-8000-000000000005";
const MEMBER_HOME = "1e000000-0000-4000-8000-000000000006";
const OUTSIDER = "1e000000-0000-4000-8000-000000000007";
const OUTSIDER_HOME = "1e000000-0000-4000-8000-000000000008";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let app: FastifyInstance;
let feedA = "", feedR = "";
const channels = new Map<string, string>();
const BUDGET = JSON.stringify({ requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 });

async function goal(space: string, owner: string, intent: string, projectId: string | null): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,'running',now())`,
    [id, space, owner, projectId, randomUUID(), randomUUID(), JSON.stringify({ intent, includes: [], excludes: [] }), BUDGET]);
  return id;
}

async function source(space: string, owner: string, name: string, readers: string[], project: string | null) {
  const id = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, readers, name });
  await db.pool.query(`UPDATE source_connections SET visibility='space_shared', project_id=$2 WHERE id=$1`, [id, project]);
  const channel = randomUUID();
  await db.pool.query(
    `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'feed','active','daily',now(),now())`, [channel, space, id, owner, `${name} channel`]);
  channels.set(id, channel);
  return id;
}

/** An important result collected `hoursAgo` (all share one base score, so only preferences reorder them). */
async function item(space: string, owner: string, connection: string, goalId: string, url: string, title: string, hoursAgo: number): Promise<string> {
  const id = randomUUID();
  const at = new Date(Date.now() - hoursAgo * 3_600_000).toISOString();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,'space_shared','full',$4,'feed_entry',$5,$6,$6,'h0','paper.test',$7,$7,$7,'excerpt_saved','summary_only','excerpt','{}'::jsonb,$7,$7)`,
    [id, space, owner, connection, title, url, at]);
  const spec = JSON.stringify({ source_connection_id: connection, source_channel_id: channels.get(connection) });
  await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
    [randomUUID(), space, goalId, connection, spec]);
  const bound = (await db.pool.query(`SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2`, [goalId, connection])).rows[0].id;
  await db.pool.query(
    `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,selection_reason,delivery_kind,associated_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v','r','r','important',NULL,'baseline',$7,$7)`,
    [randomUUID(), space, goalId, id, connection, bound, at]);
  return id;
}

type Reason = { target: string; id: string | null; basis: string; weight: number };
type Item = { key: string; title: string; ranking: { score: number; personal?: { adjustment: number; reasons: Reason[]; feedback: string | null } } };
const as = (userId: string, spaceId: string) => __setAuthIdentityForTests({ spaceId, userId });
const get = async (url: string) => {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const post = (url: string, payload: Record<string, unknown>) =>
  app.inject({ method: "POST", url, headers: { "idempotency-key": randomUUID() }, payload });
const recommended = async () => (await get("/api/v1/me/information-center/items")).items as Item[];
const titles = (items: Item[]) => items.map(i => i.title);
const allTitles = async () => titles((await get("/api/v1/me/information-center/items?view=all")).items);
const preferences = () => get("/api/v1/me/information-center/recommendations/preferences");
/** The person opens (and optionally stars) a copy in the Reader. */
const open = (userId: string, itemId: string, favorite = false) => db.pool.query(
  `INSERT INTO source_item_user_states (id,space_id,source_item_id,user_id,read_status,favorite,favorited_at,first_opened_at,last_opened_at,read_origin,created_at,updated_at)
   VALUES ($1,$2,$3,$4,'read',$5,CASE WHEN $5::boolean THEN clock_timestamp() END,clock_timestamp(),clock_timestamp(),'library',clock_timestamp(),clock_timestamp())
   ON CONFLICT (space_id,source_item_id,user_id) DO UPDATE SET read_status='read', favorite=EXCLUDED.favorite,
     favorited_at=CASE WHEN NOT EXCLUDED.favorite THEN NULL WHEN source_item_user_states.favorite THEN source_item_user_states.favorited_at ELSE clock_timestamp() END,
     last_opened_at=clock_timestamp(), updated_at=clock_timestamp()`,
  [randomUUID(), TEAM, itemId, userId, favorite]);

let agents = "", robots = "";
const ids: Record<string, string> = {};

beforeEach(async () => {
  if (!db.available) return;
  channels.clear();
  await resetTables(db.pool, ["information_recommendation_feedback", "information_recommendation_settings", "information_recommendation_shown", "information_recommendation_profiles",
    "source_item_user_states", "source_goal_items", "source_goal_bindings", "source_goals", "source_items", "source_channels", "source_connections", "operation_idempotency",
    "project_members", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  const { now } = await seedSpaceOwnerProject(db.pool, { space: OWNER_HOME, owner: OWNER, project: randomUUID(), spaceType: "personal", spaceName: "Owner home" });
  await seedSpaceOwnerProject(db.pool, { space: MEMBER_HOME, owner: MEMBER, project: randomUUID(), spaceType: "personal", spaceName: "Member home" });
  await seedSpaceOwnerProject(db.pool, { space: OUTSIDER_HOME, owner: OUTSIDER, project: randomUUID(), spaceType: "personal", spaceName: "Outsider home" });
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Lab','team',$2,$2)`, [TEAM, now]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',$5,$5),($4,$2,$6,'member','active',$5,$5)`,
    [randomUUID(), TEAM, MEMBER, randomUUID(), now, OWNER]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Rainver','active',$4,$4)`, [PROJECT, TEAM, MEMBER, now]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',$5,$5)`, [randomUUID(), TEAM, PROJECT, OWNER, now]);
  feedA = await source(TEAM, MEMBER, "Agents feed", [OWNER], PROJECT);
  feedR = await source(TEAM, MEMBER, "Robots feed", [OWNER], PROJECT);
  agents = await goal(TEAM, MEMBER, "Agent memory", PROJECT);
  robots = await goal(TEAM, MEMBER, "Robot learning", PROJECT);
  // Interleaved by time so, without preferences, the newest leads whatever its topic.
  ids.a1 = await item(TEAM, MEMBER, feedA, agents, "https://paper.test/a1", "Agents 1", 1);
  ids.r1 = await item(TEAM, MEMBER, feedR, robots, "https://paper.test/r1", "Robots 1", 2);
  ids.a2 = await item(TEAM, MEMBER, feedA, agents, "https://paper.test/a2", "Agents 2", 3);
  ids.r2 = await item(TEAM, MEMBER, feedR, robots, "https://paper.test/r2", "Robots 2", 4);
  ids.a3 = await item(TEAM, MEMBER, feedA, agents, "https://paper.test/a3", "Agents 3", 5);
  ids.r3 = await item(TEAM, MEMBER, feedR, robots, "https://paper.test/r3", "Robots 3", 6);
  as(OWNER, OWNER_HOME);
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [informationCenterModule, systemActionsModule]);
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
});

describe("Information recommendation preferences (real PG)", () => {
  it("orders the same results differently for each person from their own reading and stars, explains it, and leaves All results alone", async () => {
    if (!db.available) return;
    const baseline = titles(await recommended());
    expect(baseline).toEqual(["Agents 1", "Robots 1", "Agents 2", "Robots 2", "Agents 3", "Robots 3"]);
    const all = await allTitles();
    const storedBefore = (await db.pool.query(`SELECT count(*)::int AS n FROM source_items`)).rows[0].n;

    // The owner reads two robotics papers; the member stars one agent paper.
    await open(OWNER, ids.r1!);
    await open(OWNER, ids.r2!);
    as(MEMBER, MEMBER_HOME);
    await open(MEMBER, ids.a2!, true);

    as(OWNER, OWNER_HOME);
    const mine = await recommended();
    expect(titles(mine).slice(0, 3)).toEqual(["Robots 1", "Robots 2", "Robots 3"]);
    // Both the topic and its Source were read: each explains its own +1.
    expect(mine[0]!.ranking.personal).toMatchObject({ adjustment: 2, feedback: null, reasons: [
      { target: "topic", id: robots, basis: "learned", weight: 1 }, { target: "source", id: feedR, name: "Robots feed", basis: "learned", weight: 1 }] });
    expect(mine[0]!.ranking.score).toBe(6);
    expect(mine.find(i => i.title === "Agents 1")!.ranking.personal).toMatchObject({ adjustment: 0, reasons: [] });
    as(MEMBER, MEMBER_HOME);
    expect(titles(await recommended()).slice(0, 3)).toEqual(["Agents 1", "Agents 2", "Agents 3"]);

    // Only the order of Recommended changes: its set, All results and the stored material are the same for everyone.
    for (const person of [[OWNER, OWNER_HOME], [MEMBER, MEMBER_HOME]] as const) {
      as(person[0], person[1]);
      expect(titles(await recommended()).sort()).toEqual([...baseline].sort());
      expect(await allTitles()).toEqual(all);
      expect(((await get("/api/v1/me/information-center/items?view=all")).items as Item[]).every(i => i.ranking.personal === undefined)).toBe(true);
    }
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM source_items`)).rows[0].n).toBe(storedBefore);

    // Each person's preferences show only their own evidence.
    as(OWNER, OWNER_HOME);
    const ownerPrefs = await preferences();
    expect(ownerPrefs.topics.find((t: { goal_id: string }) => t.goal_id === robots)).toMatchObject({ setting: "learned", learned_weight: 1, effective_weight: 1, evidence: { read: 2, starred: 0 }, space_name: "Lab", project: { id: PROJECT, name: "Rainver" } });
    expect(ownerPrefs.topics.find((t: { goal_id: string }) => t.goal_id === agents)).toMatchObject({ learned_weight: 0, evidence: { read: 0 } });
    expect(ownerPrefs.sources.find((x: { source_connection_id: string }) => x.source_connection_id === feedR)).toMatchObject({ name: "Robots feed", learned_weight: 1, evidence: { read: 2 } });
    expect(ownerPrefs.sources.find((x: { source_connection_id: string }) => x.source_connection_id === feedA)).toMatchObject({ learned_weight: 0 });
    as(MEMBER, MEMBER_HOME);
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === agents)).toMatchObject({ evidence: { read: 1, starred: 1 }, learned_weight: 1 });
  });

  it("lowers a result marked Not interested and its topic, can be undone, and refuses a result the person cannot read", async () => {
    if (!db.available) return;
    const a1 = (await recommended()).find(i => i.title === "Agents 1")!;
    const marked = await post("/api/v1/me/information-center/recommendations/feedback", { key: a1.key, signal: "not_interested" });
    expect(marked.statusCode, marked.body).toBe(200);
    const after = await recommended();
    expect(after.at(-1)!.title).toBe("Agents 1");
    expect(after.at(-1)!.ranking.personal).toMatchObject({ feedback: "not_interested", reasons: expect.arrayContaining([{ target: "result", id: null, name: null, basis: "not_interested", weight: -8 }]) });
    // One explicit "not interested" also lowers its topic (learned −1) for the rest of it.
    expect(titles(after).slice(0, 3)).toEqual(["Robots 1", "Robots 2", "Robots 3"]);
    const prefs = await preferences();
    expect(prefs.feedback).toEqual([expect.objectContaining({ key: a1.key, title: "Agents 1", signal: "not_interested" })]);
    expect(prefs.topics.find((t: { goal_id: string }) => t.goal_id === agents)).toMatchObject({ learned_weight: -1, evidence: { not_interested: 1 } });
    // Stored by digest only: no address or title of the result is kept.
    const stored = (await db.pool.query(`SELECT * FROM information_recommendation_feedback`)).rows;
    expect(stored).toHaveLength(1);
    expect(JSON.stringify(stored)).not.toContain("paper.test");
    expect(stored[0].space_id).toBe(OWNER_HOME);

    // Nobody else is affected, and nobody else can read or mark it.
    as(MEMBER, MEMBER_HOME);
    expect(titles(await recommended())[0]).toBe("Agents 1");
    expect((await preferences()).feedback).toEqual([]);
    as(OUTSIDER, OUTSIDER_HOME);
    const refused = await post("/api/v1/me/information-center/recommendations/feedback", { key: a1.key, signal: "not_interested" });
    expect(refused.statusCode).toBe(404);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_recommendation_feedback WHERE user_id=$1`, [OUTSIDER])).rows[0].n).toBe(0);

    as(OWNER, OWNER_HOME);
    expect((await post("/api/v1/me/information-center/recommendations/feedback", { key: a1.key, signal: null })).statusCode).toBe(200);
    expect(titles(await recommended())[0]).toBe("Agents 1");
  });

  it("counts a result as ignored only after it was really shown on several days without being opened", async () => {
    if (!db.available) return;
    const r3 = (await recommended()).find(i => i.title === "Robots 3")!;
    // Being listed is no evidence: nothing is ignored without recorded showings.
    expect(r3.ranking.personal!.reasons).toEqual([]);
    const show = async () => {
      const response = await post("/api/v1/me/information-center/recommendations/shown", { keys: [r3.key, "url:https://elsewhere.test/not-mine"] });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data;
    };
    // An unreadable key is skipped and never stored.
    expect(await show()).toEqual({ recorded: 1 });
    expect(await show()).toEqual({ recorded: 1 });
    expect((await db.pool.query(`SELECT shown_days FROM information_recommendation_shown`)).rows).toEqual([{ shown_days: 1 }]);
    const nextDay = async () => {
      await db.pool.query(`UPDATE information_recommendation_shown SET last_shown_at = last_shown_at - interval '1 day'`);
      await show();
    };
    await nextDay();
    expect((await recommended()).find(i => i.title === "Robots 3")!.ranking.personal!.reasons).toEqual([]);
    await nextDay();
    const ignored = (await recommended()).find(i => i.title === "Robots 3")!;
    expect(ignored.ranking.personal).toMatchObject({ adjustment: -1, reasons: [{ target: "result", basis: "ignored", weight: -1 }] });
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === robots)).toMatchObject({ evidence: { ignored: 1 }, learned_weight: 0 });
    // Opening it ends the ignoring at once.
    await open(OWNER, ids.r3!);
    expect((await recommended()).find(i => i.title === "Robots 3")!.ranking.personal!.reasons.some(r => r.basis === "ignored")).toBe(false);
  });

  it("lets the person set, change and clear a topic or Source preference they read, and nothing they do not", async () => {
    if (!db.available) return;
    await open(OWNER, ids.r1!);
    await open(OWNER, ids.r2!);
    const set = (body: Record<string, unknown>) => post("/api/v1/me/information-center/recommendations/preferences", body);
    expect((await set({ target: "topic", space_id: TEAM, id: robots, setting: "less" })).statusCode).toBe(200);
    expect((await set({ target: "topic", space_id: TEAM, id: agents, setting: "more" })).statusCode).toBe(200);
    const items = await recommended();
    expect(titles(items).slice(0, 3)).toEqual(["Agents 1", "Agents 2", "Agents 3"]);
    expect(items[0]!.ranking.personal!.reasons).toEqual([expect.objectContaining({ target: "topic", id: agents, basis: "setting", weight: 2 })]);
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === robots)).toMatchObject({ setting: "less", learned_weight: 1, effective_weight: -2 });
    // Neutral silences the learned weight; "learned" returns to it.
    await set({ target: "topic", space_id: TEAM, id: robots, setting: "neutral" });
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === robots)).toMatchObject({ setting: "neutral", effective_weight: 0 });
    await set({ target: "topic", space_id: TEAM, id: robots, setting: "learned" });
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === robots)).toMatchObject({ setting: "learned", effective_weight: 1 });
    // A Source the person reads can be lowered too.
    expect((await set({ target: "source", space_id: TEAM, id: feedA, setting: "less" })).statusCode).toBe(200);
    const lowered = (await recommended()).find(i => i.title === "Agents 1")!;
    expect(lowered.ranking.personal).toMatchObject({ adjustment: 0, reasons: [expect.objectContaining({ target: "topic", weight: 2 }), expect.objectContaining({ target: "source", id: feedA, basis: "setting", weight: -2 })] });

    // Another person's topic, or one in another Space, is refused without naming it.
    const theirs = await goal(OUTSIDER_HOME, OUTSIDER, "Private interest", null);
    expect((await set({ target: "topic", space_id: OUTSIDER_HOME, id: theirs, setting: "more" })).statusCode).toBe(404);
    expect((await set({ target: "topic", space_id: OWNER_HOME, id: agents, setting: "more" })).statusCode).toBe(404);

    // Losing the Project stops applying and naming its preferences at once; regaining it restores them.
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [PROJECT, OWNER]);
    const lost = await preferences();
    expect(lost.topics).toEqual([]);
    expect(lost.sources).toEqual([]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), TEAM, PROJECT, OWNER]);
    expect((await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === agents)).toMatchObject({ setting: "more" });
  });

  it("resets everything, and reading from before the reset cannot rebuild the old preference", async () => {
    if (!db.available) return;
    await open(OWNER, ids.r1!);
    await open(OWNER, ids.r2!, true);
    const a1 = (await recommended()).find(i => i.title === "Agents 1")!;
    await post("/api/v1/me/information-center/recommendations/feedback", { key: a1.key, signal: "not_interested" });
    await post("/api/v1/me/information-center/recommendations/preferences", { target: "topic", space_id: TEAM, id: agents, setting: "less" });
    await post("/api/v1/me/information-center/recommendations/shown", { keys: [a1.key] });
    const memoryBefore = (await db.pool.query(`SELECT count(*)::int AS n FROM memory_entries`)).rows[0].n;
    expect(titles(await recommended())).not.toEqual(["Agents 1", "Robots 1", "Agents 2", "Robots 2", "Agents 3", "Robots 3"]);

    expect((await post("/api/v1/me/information-center/recommendations/reset", { confirm: false })).statusCode).toBe(422);
    const reset = await post("/api/v1/me/information-center/recommendations/reset", { confirm: true });
    expect(reset.statusCode, reset.body).toBe(200);
    const prefs = await preferences();
    expect(prefs.reset_at).not.toBeNull();
    expect(prefs.feedback).toEqual([]);
    expect(prefs.topics.every((t: { setting: string; effective_weight: number; evidence: Record<string, number> }) =>
      t.setting === "learned" && t.effective_weight === 0 && Object.values(t.evidence).every(n => n === 0))).toBe(true);
    // The earlier reads and star still exist, but no longer count: the stable order is back.
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM source_item_user_states WHERE user_id=$1`, [OWNER])).rows[0].n).toBe(2);
    expect(titles(await recommended())).toEqual(["Agents 1", "Robots 1", "Agents 2", "Robots 2", "Agents 3", "Robots 3"]);
    for (const table of ["information_recommendation_feedback", "information_recommendation_settings", "information_recommendation_shown"]) {
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM ${table} WHERE user_id=$1`, [OWNER])).rows[0].n).toBe(0);
    }
    // New reading after the reset counts again; nothing was written to general memory.
    await open(OWNER, ids.a2!);
    await open(OWNER, ids.a3!);
    expect(titles(await recommended()).slice(0, 3)).toEqual(["Agents 1", "Agents 2", "Agents 3"]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM memory_entries`)).rows[0].n).toBe(memoryBefore);
  });

  it("dates a star by when it was set: an old star's later progress never counts again, a new star after unstarring does", async () => {
    if (!db.available) return;
    const owner = { spaceId: TEAM, userId: OWNER };
    const store = new SourceItemUserStateStore(db.pool);
    // The canonical star writer (`reading.favorite.set` → favoriteMaterial → setFavorite).
    const favoriteMaterial = (_db: unknown, identity: typeof owner, _project: string, itemId: string, favorite: boolean) => store.setFavorite(identity, itemId, favorite);
    const starred = async () => (await preferences()).topics.find((t: { goal_id: string }) => t.goal_id === robots).evidence.starred;
    // Star through the canonical writer, then reset: the star predates the reset.
    await favoriteMaterial(db.pool, owner, PROJECT, ids.r1!, true);
    expect(await starred()).toBe(1);
    expect((await post("/api/v1/me/information-center/recommendations/reset", { confirm: true })).statusCode).toBe(200);
    expect(await starred()).toBe(0);
    // Only progress is saved afterwards (moves updated_at, not the star): still not counted, still starred.
    await store.upsert(owner, ids.r1!, {
      libraryStatus: null, readStatus: null, firstOpenedAt: null, lastOpenedAt: null, progress: { reader_position: 0.4 }, readOrigin: null });
    expect(await starred()).toBe(0);
    const state = (await db.pool.query(`SELECT favorite, favorited_at < updated_at AS older FROM source_item_user_states WHERE user_id=$1 AND source_item_id=$2`, [OWNER, ids.r1])).rows[0];
    expect(state).toEqual({ favorite: true, older: true });
    // Starring again while starred keeps the old time; unstarring then starring again is a new star and counts.
    await favoriteMaterial(db.pool, owner, PROJECT, ids.r1!, true);
    expect(await starred()).toBe(0);
    await favoriteMaterial(db.pool, owner, PROJECT, ids.r1!, false);
    expect((await db.pool.query(`SELECT favorited_at FROM source_item_user_states WHERE user_id=$1 AND source_item_id=$2`, [OWNER, ids.r1])).rows[0].favorited_at).toBeNull();
    await favoriteMaterial(db.pool, owner, PROJECT, ids.r1!, true);
    expect(await starred()).toBe(1);
  });

  it("inside a Project lists only that Project's topics, Sources and marks, refuses a Project the person cannot read", async () => {
    if (!db.available) return;
    const homeFeed = await source(OWNER_HOME, OWNER, "Private feed", [], null);
    const homeTopic = await goal(OWNER_HOME, OWNER, "Private hobby", null);
    await item(OWNER_HOME, OWNER, homeFeed, homeTopic, "https://paper.test/private", "Private hobby paper", 0.5);
    const mine = (await recommended()).find(i => i.title === "Private hobby paper")!;
    const a1 = (await recommended()).find(i => i.title === "Agents 1")!;
    await post("/api/v1/me/information-center/recommendations/feedback", { key: mine.key, signal: "not_interested" });
    await post("/api/v1/me/information-center/recommendations/feedback", { key: a1.key, signal: "more_like_this" });
    const everywhere = await preferences();
    expect(everywhere.scope).toBeNull();
    expect(everywhere.topics.map((t: { goal_id: string }) => t.goal_id)).toContain(homeTopic);
    const scoped = await get(`/api/v1/me/information-center/recommendations/preferences?space_id=${TEAM}&project_id=${PROJECT}`);
    expect(scoped.scope).toEqual({ space_id: TEAM, project_id: PROJECT });
    expect(scoped.topics.map((t: { goal_id: string }) => t.goal_id).sort()).toEqual([agents, robots].sort());
    expect(scoped.sources.map((t: { source_connection_id: string }) => t.source_connection_id).sort()).toEqual([feedA, feedR].sort());
    // Only the mark made through this Project is named; the private one is only counted, never titled.
    expect(scoped.feedback.map((f: { title: string }) => f.title)).toEqual(["Agents 1"]);
    expect(scoped.hidden_feedback).toBe(1);
    expect(JSON.stringify(scoped)).not.toContain("Private");
    // Weights are person-wide: the same topic carries the same weight in either read.
    const weight = (list: { goal_id: string; effective_weight: number }[]) => list.find(t => t.goal_id === agents)!.effective_weight;
    expect(weight(scoped.topics)).toBe(weight(everywhere.topics));
    const status = async (url: string) => (await app.inject({ method: "GET", url })).statusCode;
    expect(await status(`/api/v1/me/information-center/recommendations/preferences?project_id=${PROJECT}`)).toBe(422);
    expect(await status(`/api/v1/me/information-center/recommendations/preferences?space_id=${TEAM}`)).toBe(422);
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [PROJECT, OWNER]);
    expect(await status(`/api/v1/me/information-center/recommendations/preferences?space_id=${TEAM}&project_id=${PROJECT}`)).toBe(404);
  });
});
