import { endProjectDataConsents } from "../src/composition/projectConsentRevocation.js";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { topicSimilarity, topicTokens } from "../src/modules/informationCenter/readModel.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedRun, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { ProjectReadingTools } from "../src/modules/sources/projectReadingTools.js";
import type { RunRecord } from "../src/modules/runs/repository.js";
import { ProjectMonitoringService } from "../src/modules/projects/monitoring/service.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { PgProjectRepository } from "../src/modules/projects/repository.js";
import { readPersonalNotifications } from "../src/modules/notifications/operationalAlerts.js";

// Real-Postgres coverage for the personal Information Center: cross-Space follows and material
// through each Space's own read gates and the goal domain's unavailable-Source filter, summary
// copies without body-derived signals, stable pages, topic relations with history and undo, and
// same-Space Project supply only of explicitly approved, shareable material every reader reads.

const PERSONAL = "1c000000-0000-4000-8000-000000000001";
const TEAM = "1c000000-0000-4000-8000-000000000002";
const OWNER = "1c000000-0000-4000-8000-000000000003";
const MEMBER = "1c000000-0000-4000-8000-000000000004";
const OUTSIDER = "1c000000-0000-4000-8000-000000000005";
const OUTSIDER_SPACE = "1c000000-0000-4000-8000-000000000006";
const PERSONAL_PROJECT = "1c000000-0000-4000-8000-000000000007";
const TEAM_PROJECT = "1c000000-0000-4000-8000-000000000008";
const OUTSIDER_PROJECT = "1c000000-0000-4000-8000-000000000009";
const NEWCOMER = "1c000000-0000-4000-8000-00000000000a";

const db = useTestDatabase(import.meta.filename, { max: 5 });
let app: FastifyInstance;
let personalSource = "", memberSource = "", teamSource = "", credentialedSource = "", unprovenSource = "", sharedSubjectSource = "";
const channels = new Map<string, string>();

const BUDGET = JSON.stringify({ requests_per_run: 8, items_per_source: 20, agent_attempts: 2, repair_attempts: 2, interval_seconds: 86400 });

async function goal(space: string, owner: string, intent: string, projectId: string | null = null): Promise<string> {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,'running',now())`,
    [id, space, owner, projectId, randomUUID(), randomUUID(), JSON.stringify({ intent, includes: [], excludes: [] }), BUDGET],
  );
  return id;
}

/** A Source the goal domain itself can resolve: shared connection with an active channel. */
async function source(space: string, owner: string, name: string, input: { readers?: string[]; consent?: Record<string, unknown>; egress?: "internal_only"; project?: string } = {}) {
  const id = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, readers: input.readers, consent: input.consent, egress: input.egress, name });
  await db.pool.query(`UPDATE source_connections SET visibility='space_shared', project_id=$2 WHERE id=$1`, [id, input.project ?? null]);
  const channel = randomUUID();
  await db.pool.query(
    `INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'feed','active','daily',now(),now())`, [channel, space, id, owner, `${name} channel`]);
  channels.set(id, channel);
  return id;
}

async function item(space: string, owner: string, connection: string, goalId: string, input: {
  url: string; title: string; selection?: string; reason?: string | null; delivery?: string; hoursAgo?: number;
  visibility?: "private" | "space_shared"; access?: "full" | "summary";
}): Promise<string> {
  const id = randomUUID();
  const at = new Date(Date.now() - (input.hoursAgo ?? 1) * 3_600_000).toISOString();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,occurred_at,first_seen_at,last_seen_at,content_state,retention_policy,excerpt,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'feed_entry',$7,$8,$8,'h0','paper.test',$9,$9,$9,'excerpt_saved','summary_only','excerpt','{}'::jsonb,$9,$9)`,
    [id, space, owner, input.visibility ?? "private", input.access ?? "full", connection, input.title, input.url, at],
  );
  const spec = JSON.stringify({ source_connection_id: connection, source_channel_id: channels.get(connection) });
  await db.pool.query(
    `INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,
    [randomUUID(), space, goalId, connection, spec],
  );
  const bound = (await db.pool.query(`SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2`, [goalId, connection])).rows[0].id;
  await db.pool.query(
    `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,selection_reason,delivery_kind,associated_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v','r','r',$7,$8,$9,$10,$10)`,
    [randomUUID(), space, goalId, id, connection, bound, input.selection ?? "important", input.reason ?? null, input.delivery ?? "baseline", at],
  );
  return id;
}

type Item = { key: string; title: string; url: string; read_path: string | null; reason: { kind: string; text: string | null } | null; ranking: { score: number; factors: string[] }; provenance: { space_id: string; goal_id: string; full_access: boolean; reader_path: string | null; selection_status: string }[] };
const as = (userId: string, spaceId = PERSONAL) => __setAuthIdentityForTests({ spaceId, userId });
const get = async (url: string) => {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
};
const post = (url: string, key: string, payload?: Record<string, unknown>) =>
  app.inject({ method: "POST", url, headers: { "idempotency-key": key }, ...(payload === undefined ? {} : { payload }) });
const supplyOf = async () => get(`/api/v1/projects/${TEAM_PROJECT}/information-supply`);

beforeEach(async () => {
  if (!db.available) return;
  channels.clear();
  await resetTables(db.pool, ["activity_records", "information_topic_relations", "information_supply_grants", "source_goal_items", "source_goal_bindings", "source_goals", "source_items", "source_channels", "source_connections", "credentials", "operation_idempotency", "project_members", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  const { now } = await seedSpaceOwnerProject(db.pool, { space: PERSONAL, owner: OWNER, project: PERSONAL_PROJECT, spaceType: "personal", spaceName: "Mine", ownerDisplayName: "Owner", projectName: "Reading notes" });
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Lab','team',$2,$2)`, [TEAM, now]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Member','active',$2,$2,'member@test.invalid','system'),($3,'Newcomer','active',$2,$2,'new@test.invalid','system')`, [MEMBER, now, NEWCOMER]);
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',$5,$5),($4,$2,$6,'member','active',$5,$5)`,
    [randomUUID(), TEAM, MEMBER, randomUUID(), now, OWNER],
  );
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Rainver','active',$4,$4)`, [TEAM_PROJECT, TEAM, MEMBER, now]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',$5,$5)`, [randomUUID(), TEAM, TEAM_PROJECT, OWNER, now]);
  await seedSpaceOwnerProject(db.pool, { space: OUTSIDER_SPACE, owner: OUTSIDER, project: OUTSIDER_PROJECT, spaceType: "personal", spaceName: "Outsider" });
  personalSource = await source(PERSONAL, OWNER, "arXiv");
  memberSource = await source(TEAM, MEMBER, "Member feed", { readers: [OWNER], project: TEAM_PROJECT });
  // The owner's explicit consent: they are its only data subject and the Project's readers may read it.
  teamSource = await source(TEAM, OWNER, "Lab feed", { readers: [MEMBER], consent: { subject_user_ids: [OWNER] }, egress: "internal_only" });
  unprovenSource = await source(TEAM, OWNER, "No subject record", { readers: [MEMBER] });
  sharedSubjectSource = await source(TEAM, OWNER, "About Member", { readers: [MEMBER], consent: { subject_user_ids: [OWNER, MEMBER] } });
  credentialedSource = await source(TEAM, OWNER, "Paid feed", { readers: [MEMBER], consent: { subject_user_ids: [OWNER] } });
  const credential = randomUUID();
  await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at) VALUES ($1,$2,$3,'Paid','api_key','enc:x','[]'::jsonb,'{}'::jsonb,now(),now())`, [credential, TEAM, OWNER]);
  await db.pool.query(`UPDATE source_connections SET credential_id=$2 WHERE id=$1`, [credentialedSource, credential]);
  as(OWNER);
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [informationCenterModule, knowledgeModule, systemActionsModule]);
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
});

describe("Information Center (real PG)", () => {
  it("lists follows and material across Spaces, merging duplicates with every provenance", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "AI Agent long-term memory");
    const team = await goal(TEAM, MEMBER, "Multi-agent collaboration for Rainver", TEAM_PROJECT);
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/memgpt", title: "MemGPT", reason: "Directly usable memory tiering", hoursAgo: 3 });
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/background", title: "Background survey", selection: "unjudged", hoursAgo: 2 });
    await item(TEAM, MEMBER, memberSource, team, { url: "https://paper.test/memgpt", title: "MemGPT", reason: "Shared memory for agents", hoursAgo: 1, visibility: "space_shared" });

    const follows = await get("/api/v1/me/information-center/follows");
    expect(follows.unavailable_spaces).toEqual([]);
    const byId = new Map(follows.follows.map((f: { goal_id: string }) => [f.goal_id, f]));
    expect(byId.get(mine)).toMatchObject({ scope: "personal", manager: { kind: "you" }, space: { id: PERSONAL, type: "personal" }, can_manage: true });
    expect(byId.get(team)).toMatchObject({ scope: "project", manager: { kind: "other", name: "Member" }, project: { id: TEAM_PROJECT, name: "Rainver" }, can_manage: false });

    const recommended = await get("/api/v1/me/information-center/items");
    expect(recommended).toMatchObject({ truncated: false, next_cursor: null });
    expect(recommended.items).toHaveLength(1);
    const [memgpt] = recommended.items as Item[];
    expect(memgpt).toMatchObject({ url: "https://paper.test/memgpt", recommended: true, reason: { kind: "important" }, external_model_allowed: true });
    expect(memgpt!.provenance.map(p => p.space_id).sort()).toEqual([PERSONAL, TEAM].sort());
    expect(memgpt!.provenance.every(p => p.full_access && p.reader_path?.startsWith("/spaces/"))).toBe(true);
    // The Read button opens the person's own copy first; the ranking says why it leads.
    expect(memgpt!.read_path).toContain(PERSONAL);
    expect(memgpt!.ranking.factors).toEqual(expect.arrayContaining(["important", "several_topics", "your_topic"]));

    const all = await get("/api/v1/me/information-center/items?view=all");
    expect(all.items.map((i: Item) => i.title).sort()).toEqual(["Background survey", "MemGPT"]);
    const onlyMine = await get(`/api/v1/me/information-center/items?view=all&goal_id=${mine}`);
    expect(onlyMine.items.flatMap((i: Item) => i.provenance.map(p => p.goal_id))).toEqual([mine, mine]);
    const onlyProject = await get(`/api/v1/me/information-center/items?view=all&space_id=${TEAM}&project_id=${TEAM_PROJECT}`);
    expect(onlyProject.items).toHaveLength(1);
    expect(onlyProject.items[0].provenance).toHaveLength(1);
    expect(await get(`/api/v1/me/information-center/items?view=all&source_connection_id=${personalSource}`)).toMatchObject({ items: [{}, {}] });

    // A Project view is scoped on the server: only that Project's follows and results, after the Project read.
    const projectFollows = await get(`/api/v1/me/information-center/follows?space_id=${TEAM}&project_id=${TEAM_PROJECT}`);
    expect(projectFollows.follows.map((f: { goal_id: string }) => f.goal_id)).toEqual([team]);
    const projectItems = await get(`/api/v1/me/information-center/items?view=all&space_id=${TEAM}&project_id=${TEAM_PROJECT}`);
    expect(projectItems.items.flatMap((i: Item) => i.provenance.map(p => p.goal_id))).toEqual([team]);
    expect((await app.inject({ method: "GET", url: `/api/v1/me/information-center/follows?project_id=${TEAM_PROJECT}` })).statusCode).toBe(422);
    const refused = await app.inject({ method: "GET", url: `/api/v1/me/information-center/follows?space_id=${OUTSIDER_SPACE}&project_id=${OUTSIDER_PROJECT}` });
    expect(refused.statusCode).toBe(404);
    expect(refused.json().error).toBe("information_scope_unavailable");
    expect((await app.inject({ method: "GET", url: `/api/v1/me/information-center/items?space_id=${OUTSIDER_SPACE}&project_id=${OUTSIDER_PROJECT}` })).statusCode).toBe(404);
    // One result by its key, whatever page of the list is loaded, through the same gates.
    const background = all.items.find((i: Item) => i.title === "Background survey") as Item & { key: string };
    const one = await get(`/api/v1/me/information-center/items?view=all&limit=1&key=${encodeURIComponent(background.key)}`);
    expect(one.items.map((i: Item) => i.title)).toEqual(["Background survey"]);

    // The browsed Space carries no authority: another person sees none of it.
    as(OUTSIDER);
    expect((await get(`/api/v1/me/information-center/items?view=all&key=${encodeURIComponent(background.key)}`)).items).toEqual([]);
    expect((await get("/api/v1/me/information-center/items?view=all")).items).toEqual([]);
    expect((await get("/api/v1/me/information-center/follows")).follows).toEqual([]);

    // Losing the Team Space withdraws its follows and its copy at once; nothing was copied out of it.
    as(OWNER);
    await db.pool.query(`UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    const after = await get("/api/v1/me/information-center/items?view=all");
    expect(after.items.flatMap((i: Item) => i.provenance.map(p => p.space_id))).toEqual([PERSONAL, PERSONAL]);
    expect((await get("/api/v1/me/information-center/follows")).follows.map((f: { goal_id: string }) => f.goal_id)).toEqual([mine]);
  });

  it("keeps summary copies free of body-derived signals and withholds Sources the goal domain finds unavailable", async () => {
    if (!db.available) return;
    const team = await goal(TEAM, MEMBER, "Agent collaboration", TEAM_PROJECT);
    await item(TEAM, MEMBER, memberSource, team, { url: "https://paper.test/summary", title: "Summary only", reason: "Secret reasoning from the body", delivery: "evidenced_change", visibility: "space_shared", access: "summary" });

    const summary = (await get("/api/v1/me/information-center/items?view=all")).items as Item[];
    expect(summary).toHaveLength(1);
    expect(summary[0]).toMatchObject({ read_path: null, reason: null, recommended: false });
    expect(summary[0]!.provenance[0]).toMatchObject({ full_access: false, reader_path: null, selection_status: "unjudged", delivery_kind: "unknown_freshness" });
    expect(JSON.stringify(summary)).not.toContain("Secret reasoning");
    // A judgment read only in summary does not recommend the item.
    expect((await get("/api/v1/me/information-center/items")).items).toEqual([]);

    // The same address collected where the person reads it in full: every copy stays, the link opens the full one.
    const mine = await goal(PERSONAL, OWNER, "Agent memory");
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/summary", title: "Summary only", reason: "My reason", hoursAgo: 5 });
    const merged = (await get("/api/v1/me/information-center/items?view=all")).items as Item[];
    expect(merged).toHaveLength(1);
    expect(merged[0]!.provenance.map(p => [p.space_id, p.full_access]).sort()).toEqual([[PERSONAL, true], [TEAM, false]].sort());
    expect(merged[0]!.read_path).toContain(PERSONAL);
    expect(merged[0]!.reason).toMatchObject({ kind: "important", text: "My reason" });

    // Ownership drift on the team Source: the goal domain marks it unavailable, so its copy leaves here too,
    // even though the item's own consent would still admit the reader.
    await db.pool.query(`UPDATE source_connections SET owner_user_id=$2 WHERE id=$1`, [memberSource, NEWCOMER]);
    const drifted = (await get("/api/v1/me/information-center/items?view=all")).items as Item[];
    expect(drifted.flatMap(i => i.provenance.map(p => p.space_id))).toEqual([PERSONAL]);
  });

  it("pages every result in a stable, explained order with no per-Space or merged ceiling", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "Agent memory");
    const team = await goal(TEAM, MEMBER, "Agent collaboration", TEAM_PROJECT);
    for (let i = 0; i < 104; i++) await item(PERSONAL, OWNER, personalSource, mine, { url: `https://paper.test/p${i}`, title: `P${i}`, selection: "unjudged", hoursAgo: 10 + i });
    await item(TEAM, MEMBER, memberSource, team, { url: "https://paper.test/fresh", title: "Fresh", selection: "unjudged", delivery: "new_publication", hoursAgo: 1, visibility: "space_shared" });
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/key", title: "Key paper", reason: "Core", hoursAgo: 200 });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: { items: Item[]; next_cursor: string | null; truncated: boolean } = await get(`/api/v1/me/information-center/items?view=all&limit=40${cursor ? `&cursor=${cursor}` : ""}`);
      seen.push(...page.items.map(i => i.key));
      expect(page.truncated).toBe(page.next_cursor !== null);
      cursor = page.next_cursor;
      pages++;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toHaveLength(106);
    expect(new Set(seen).size).toBe(106);
    // "All" is newest first.
    expect(seen[0]).toBe("url:https://paper.test/fresh");

    // Recommended ranks the person's important material above a newer publication of someone else's topic, and says why.
    const recommended = (await get("/api/v1/me/information-center/items?limit=1")) as { items: Item[]; next_cursor: string };
    expect(recommended.items[0]).toMatchObject({ title: "Key paper", ranking: { factors: ["important", "your_topic"] } });
    const second = (await get(`/api/v1/me/information-center/items?limit=1&cursor=${recommended.next_cursor}`)) as { items: Item[]; next_cursor: string | null };
    expect(second.items[0]).toMatchObject({ title: "Fresh", ranking: { factors: ["new_or_changed"] } });
    expect(second.next_cursor).toBeNull();
    expect((await app.inject({ method: "GET", url: "/api/v1/me/information-center/items?cursor=bad" })).statusCode).toBe(422);
  });

  it("pages very long addresses by a bounded key and refuses a malformed, foreign or unscoped request with 422, never 500", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "Agent memory");
    const long = (n: number) => `https://paper.test/${n}/${"深层路径-".repeat(150)}`;
    for (const n of [1, 2, 3]) await item(PERSONAL, OWNER, personalSource, mine, { url: long(n), title: `Long ${n}`, selection: "unjudged", hoursAgo: n });
    const keys: string[] = [];
    let cursor: string | null = null;
    do {
      const page: { items: Item[]; next_cursor: string | null } = await get(`/api/v1/me/information-center/items?view=all&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      keys.push(...page.items.map(i => i.key));
      if (page.next_cursor) expect(page.next_cursor.length).toBeLessThan(2000);
      cursor = page.next_cursor;
    } while (cursor);
    expect(keys).toHaveLength(3);
    expect(keys.every(k => k.startsWith("urlh:"))).toBe(true);
    // A detail link carries the bounded key and reads that one result.
    const one = await get(`/api/v1/me/information-center/items?view=all&key=${encodeURIComponent(keys[1]!)}`);
    expect(one.items.map((i: Item) => i.title)).toEqual(["Long 2"]);
    const page = await get("/api/v1/me/information-center/items?view=all&limit=1");
    const status = async (url: string) => (await app.inject({ method: "GET", url })).statusCode;
    const forged = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const valid = JSON.parse(Buffer.from(page.next_cursor, "base64url").toString("utf8"));
    for (const bad of [{ ...valid, t: "1" }, { ...valid, t: "2026-02-30T00:00:00Z" }, { ...valid, s: 2 ** 40 }, { ...valid, k: "" }, { ...valid, k: "x".repeat(5000) },
      { ...valid, t: "2026-12-20 09:30:00+99:99" }, { ...valid, t: "2026-12-20 09:30:00+14:30" }, { ...valid, k: "url:\u0000" }]) {
      expect(await status(`/api/v1/me/information-center/items?view=all&cursor=${forged(bad)}`)).toBe(422);
    }
    // A real offset is accepted (the same position written in another zone).
    expect(await status(`/api/v1/me/information-center/items?view=all&cursor=${forged({ ...valid, t: new Date(valid.t).toISOString().replace("Z", "+00:00") })}`)).toBe(200);
    // A cursor continues only the list it was issued for: another view or Space filter is refused.
    expect(await status(`/api/v1/me/information-center/items?view=recommended&cursor=${page.next_cursor}`)).toBe(422);
    expect(await status(`/api/v1/me/information-center/items?view=all&space_id=${PERSONAL}&cursor=${page.next_cursor}`)).toBe(422);
    expect(await status(`/api/v1/me/information-center/items?view=all&project_id=${PERSONAL_PROJECT}`)).toBe(422);
  });

  it("finds a duplicate topic before a new follow is requested", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "持续关注 AI Agent 长期记忆和多 Agent 协作");
    await goal(PERSONAL, OWNER, "Weekly cooking recipes");
    const similar = await get(`/api/v1/me/information-center/similar?q=${encodeURIComponent("AI Agent 长期记忆")}`);
    expect(similar.matches.map((m: { goal_id: string }) => m.goal_id)).toEqual([mine]);
    expect(similar.matches[0]).toMatchObject({ scope: "personal", can_manage: true });
    expect(topicSimilarity(topicTokens("agent memory"), topicTokens("cooking"))).toBe(0);
    expect((await app.inject({ method: "GET", url: "/api/v1/me/information-center/similar?q=a" })).statusCode).toBe(422);
  });

  it("relates and merges readable topics across Spaces, keeps history, undoes and never names a lost end", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "Agent memory");
    const team = await goal(TEAM, MEMBER, "Agent collaboration", TEAM_PROJECT);
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/a", title: "A" });
    const body = { kind: "merged_into", from: { space_id: PERSONAL, goal_id: mine }, to: { space_id: TEAM, goal_id: team }, reason: "Same interest" };
    const created = await post("/api/v1/me/information-center/relations", "merge-1", body);
    expect(created.statusCode, created.body).toBe(201);
    const relation = created.json().data.relation;
    expect(relation).toMatchObject({ kind: "merged_into", status: "active", created_by: "person" });
    // The same request again is one relation.
    expect((await post("/api/v1/me/information-center/relations", "merge-1", body)).json()).toEqual(created.json());
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_topic_relations`)).rows[0].n).toBe(1);
    // A topic merged once cannot be merged elsewhere, and the opposite merge would be a cycle.
    const reverse = await post("/api/v1/me/information-center/relations", "merge-2", { ...body, from: body.to, to: body.from });
    expect(reverse.statusCode).toBe(409);

    const follows = await get("/api/v1/me/information-center/follows");
    expect(follows.follows.find((f: { goal_id: string }) => f.goal_id === mine)).toMatchObject({ merged: true });
    // Viewing the target topic gathers the merged topic's material.
    expect((await get(`/api/v1/me/information-center/items?view=all&goal_id=${team}`)).items.map((i: Item) => i.title)).toEqual(["A"]);

    // Losing the Team Space: history keeps the row but no longer names the team topic, and undo still works
    // without revealing it.
    await db.pool.query(`UPDATE space_memberships SET status='left' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    const masked = (await get("/api/v1/me/information-center/relations")).relations[0];
    expect(masked).toMatchObject({ readable: false, to: null, reason: null, from: { goal_id: mine } });
    expect(JSON.stringify(masked)).not.toContain(team);
    const revoked = await post(`/api/v1/me/information-center/relations/${relation.id}/revoke`, "undo-1");
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json().data.relation).toMatchObject({ status: "revoked", revoked_by: "person", to: null });
    expect(revoked.body).not.toContain(team);
    await db.pool.query(`UPDATE space_memberships SET status='active' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    const history = await get("/api/v1/me/information-center/relations");
    expect(history.relations).toHaveLength(1);
    expect(history.relations[0]).toMatchObject({ status: "revoked", readable: true });
    expect((await get("/api/v1/me/information-center/follows")).follows.find((f: { goal_id: string }) => f.goal_id === mine)).toMatchObject({ merged: false });

    // A topic the person cannot read cannot be named.
    const hidden = await goal(OUTSIDER_SPACE, OUTSIDER, "Private");
    const refused = await post("/api/v1/me/information-center/relations", "rel-hidden", { kind: "related", from: { space_id: PERSONAL, goal_id: mine }, to: { space_id: OUTSIDER_SPACE, goal_id: hidden } });
    expect(refused.statusCode).toBe(404);
    // Another person cannot undo the owner's relation.
    as(OUTSIDER);
    expect((await post(`/api/v1/me/information-center/relations/${relation.id}/revoke`, "undo-other")).statusCode).toBe(404);
  });

  it("supplies only explicitly approved, shareable material every Project reader reads, in the same Space", async () => {
    if (!db.available) return;
    const personalTopic = await goal(PERSONAL, OWNER, "Agent memory");
    const crossSpace = await post("/api/v1/me/information-center/supplies", "supply-cross", { goal_space_id: PERSONAL, goal_id: personalTopic, target_project_id: TEAM_PROJECT, conditions: { source_connection_ids: [personalSource] } });
    expect(crossSpace.statusCode).toBe(409);
    expect(crossSpace.json().error.metadata).toMatchObject({ code: "information_supply_cross_space_unsupported" });
    // A Project the person cannot read is simply not found.
    expect((await post("/api/v1/me/information-center/supplies", "supply-hidden", { goal_space_id: PERSONAL, goal_id: personalTopic, target_project_id: OUTSIDER_PROJECT, conditions: { source_connection_ids: [personalSource] } })).statusCode).toBe(404);

    const teamTopic = await goal(TEAM, OWNER, "Agent collaboration");
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/important", title: "Important", reason: "My private reason", visibility: "space_shared" });
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/other", title: "Unjudged", selection: "unjudged", visibility: "space_shared" });
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/dropped", title: "Dropped", selection: "not_selected", visibility: "space_shared" });
    // Approved Source, but this item is private to the owner: a Project reader does not read it, so it never goes.
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/private", title: "Private note", visibility: "private" });
    for (const [src, title] of [[credentialedSource, "Paid"], [unprovenSource, "Unproven"], [sharedSubjectSource, "About Member"]] as const) {
      await item(TEAM, OWNER, src, teamTopic, { url: `https://paper.test/${title}`, title, reason: "Behind my account", visibility: "space_shared" });
    }
    const request = (sources: string[], selection = "important") => ({ goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT, conditions: { selection, source_connection_ids: sources } });
    // No Source named, a credentialed one, one with no subject record (proves nothing) or another person as subject: refused.
    expect((await post("/api/v1/me/information-center/supplies", "s-none", { goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT })).statusCode).toBe(422);
    for (const [key, src] of [["s-paid", credentialedSource], ["s-unproven", unprovenSource], ["s-subject", sharedSubjectSource], ["s-foreign", memberSource]] as const) {
      const refused = await post("/api/v1/me/information-center/supplies", key, request([teamSource, src]));
      expect(refused.statusCode, `${key}: ${refused.body}`).toBe(422);
      expect(refused.json().error.metadata).toMatchObject({ code: "information_supply_source_not_shareable" });
    }
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_supply_grants`)).rows[0].n).toBe(0);

    // Two requests with different keys race on the empty row: one grant, both answered with it.
    const [first, second] = await Promise.all([
      post("/api/v1/me/information-center/supplies", "supply-a", request([teamSource])),
      post("/api/v1/me/information-center/supplies", "supply-b", request([teamSource])),
    ]);
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    const grant = first.json().data.grant;
    expect(second.json().data.grant.id).toBe(grant.id);
    expect(grant).toMatchObject({ status: "active", state: "supplying", conditions: { selection: "important", source_connection_ids: [teamSource] }, target_project_name: "Rainver" });
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_supply_grants WHERE status='active'`)).rows[0].n).toBe(1);
    expect((await post("/api/v1/me/information-center/supplies", "supply-c", request([teamSource], "all"))).statusCode).toBe(409);

    // A Project reader sees the supplied pointer only: title, address and times, never the owner's reason.
    as(MEMBER, TEAM);
    const supplied = await supplyOf();
    expect(supplied.items.map((i: { title: string }) => i.title)).toEqual(["Important"]);
    expect(supplied.items[0]).toMatchObject({ url: "https://paper.test/important", supplied_by: "Owner" });
    expect(supplied.supplies).toEqual([{ grant_id: grant.id, supplied_by: "Owner", selection: "important", state: "supplying", supplied_count: 1 }]);
    expect(JSON.stringify(supplied)).not.toMatch(/My private reason|Agent collaboration|Lab feed/);
    // Someone outside the Project reads nothing.
    as(OUTSIDER, TEAM);
    expect((await app.inject({ method: "GET", url: `/api/v1/projects/${TEAM_PROJECT}/information-supply` })).statusCode).not.toBe(200);

    as(OWNER);
    const follows = await get("/api/v1/me/information-center/follows");
    expect(follows.follows.find((f: { goal_id: string }) => f.goal_id === teamTopic).supplies[0]).toMatchObject({ id: grant.id, supplied_count: 1, state: "supplying" });

    // A new Project reader the Source's consent does not admit stops the item for everyone, until consent names them.
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), TEAM, NEWCOMER]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, NEWCOMER]);
    as(MEMBER, TEAM);
    expect((await supplyOf()).items).toEqual([]);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',$2::jsonb) WHERE id=$1`, [teamSource, JSON.stringify([MEMBER, NEWCOMER])]);
    expect((await supplyOf()).items).toHaveLength(1);
    // Consent drift: naming another subject later stops it again.
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{subject_user_ids}',$2::jsonb) WHERE id=$1`, [teamSource, JSON.stringify([OWNER, MEMBER])]);
    expect((await supplyOf()).items).toEqual([]);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{subject_user_ids}',$2::jsonb) WHERE id=$1`, [teamSource, JSON.stringify([OWNER])]);

    // Losing write access to the Project pauses supply without touching the grant, and the state says so.
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    const paused = await supplyOf();
    expect(paused.items).toEqual([]);
    expect(paused.supplies[0]).toMatchObject({ state: "paused_access", supplied_count: 0 });
    await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    expect((await supplyOf()).items).toHaveLength(1);

    // A Project manager demoting the giver through the product stops the supply and tells the giver and the managers,
    // naming neither the topic nor its Sources; leaving while that notice is still open does not repeat it.
    const projects = new PgProjectRepository(db.pool);
    const notices = async () => (await db.pool.query(`SELECT user_id,payload_json FROM activity_records WHERE payload_json->>'pointer_type'='information_supply_stopped' ORDER BY user_id`)).rows;
    await projects.addMember({ spaceId: TEAM, userId: MEMBER }, TEAM_PROJECT, { user_id: OWNER, role: "viewer" });
    expect((await supplyOf()).supplies[0]).toMatchObject({ state: "paused_access" });
    const stopped = await notices();
    expect(stopped.map(r => [r.user_id, r.payload_json.audience])).toEqual([[OWNER, "giver"], [MEMBER, "project_manager"]].sort((a, b) => a[0]!.localeCompare(b[0]!)));
    for (const r of stopped) {
      expect(r.payload_json).toMatchObject({ grant_id: grant.id, reason: "supplier_access_lost" });
      expect(JSON.stringify(r.payload_json)).not.toMatch(new RegExp(`${teamSource}|Lab feed|Important`));
    }
    // The giver's notice is theirs alone and names no Project; the manager's stays bound to the Project.
    expect(stopped.find(r => r.user_id === OWNER)!.payload_json.project_id).toBeUndefined();
    expect(stopped.find(r => r.user_id === MEMBER)!.payload_json.project_id).toBe(TEAM_PROJECT);
    await projects.addMember({ spaceId: TEAM, userId: MEMBER }, TEAM_PROJECT, { user_id: OWNER, role: "member" });
    expect((await notices())).toHaveLength(2);
    // A Space admin whose member row is removed still writes the Project: nothing stopped, nobody is told.
    await db.pool.query(`UPDATE activity_records SET status='archived' WHERE payload_json->>'pointer_type'='information_supply_stopped'`);
    await db.pool.query(`UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    await projects.removeMember({ spaceId: TEAM, userId: MEMBER }, TEAM_PROJECT, OWNER, endProjectDataConsents);
    expect((await supplyOf()).supplies[0]).toMatchObject({ state: "supplying" });
    expect(await notices()).toHaveLength(2);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM activity_records WHERE payload_json->>'pointer_type'='information_supply_stopped' AND status='raw'`)).rows[0].n).toBe(0);
    await db.pool.query(`UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, OWNER]);
    // Leaving the Project for real: the giver still reads their notice in their own Inbox read after the Project is
    // gone to them, the manager reads theirs, and nobody else reads either.
    await projects.removeMember({ spaceId: TEAM, userId: MEMBER }, TEAM_PROJECT, OWNER, endProjectDataConsents);
    expect((await supplyOf()).supplies[0]).toMatchObject({ state: "paused_access" });
    const inbox = async (user: string) => (await readPersonalNotifications(db.pool, user, TEAM)).filter(n => /supply/.test(n.title ?? ""));
    expect((await inbox(OWNER)).map(n => n.title)).toEqual(["Your supply to a Project stopped"]);
    expect((await inbox(MEMBER)).map(n => n.title)).toEqual(["A supply to your Project stopped"]);
    expect(await inbox(NEWCOMER)).toEqual([]);
    expect(JSON.stringify(await inbox(OWNER))).not.toMatch(/Lab feed|Important|Agent collaboration/);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, OWNER]);
    expect((await supplyOf()).items).toHaveLength(1);

    // A grant from before Sources were named supplies nothing and asks to be made again.
    const legacy = randomUUID();
    const other = await goal(TEAM, OWNER, "Older topic");
    await item(TEAM, OWNER, teamSource, other, { url: "https://paper.test/legacy", title: "Legacy", visibility: "space_shared" });
    await db.pool.query(`INSERT INTO information_supply_grants (id,space_id,owner_user_id,goal_id,target_project_id,conditions_json) VALUES ($1,$2,$3,$4,$5,'{"selection":"important"}')`, [legacy, TEAM, OWNER, other, TEAM_PROJECT]);
    const withLegacy = await supplyOf();
    expect(withLegacy.items.map((i: { title: string }) => i.title)).toEqual(["Important"]);
    expect(withLegacy.supplies.find((s: { grant_id: string }) => s.grant_id === legacy)).toMatchObject({ state: "needs_sources", supplied_count: 0 });

    as(OWNER);
    const revoked = await post(`/api/v1/me/information-center/supplies/${grant.id}/revoke`, "stop-1");
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json().data.grant).toMatchObject({ status: "revoked", state: "stopped" });
    as(MEMBER, TEAM);
    expect((await supplyOf()).items).toEqual([]);
    expect((await db.pool.query(`SELECT status FROM information_supply_grants WHERE id=$1`, [grant.id])).rows).toEqual([{ status: "revoked" }]);
  });

  it("lists one Project material list: its topics, its materials, the reader's own private links and same-Space supply, merged and re-checked", async () => {
    if (!db.available) return;
    const reading = (user: string, project: string, input: Record<string, unknown> = {}, privateLinks = true) =>
      new ReadingService(db.pool).list({ spaceId: TEAM, userId: user }, { view: "all", ...input }, project, { privateLinks });
    const titles = (page: { items: { title: string }[] }) => page.items.map(i => i.title).sort();
    // A Project topic collects A; the owner's personal topic supplies A (same address) and C to the Project.
    const projectTopic = await goal(TEAM, MEMBER, "Agents in Rainver", TEAM_PROJECT);
    const fromTopic = await item(TEAM, MEMBER, memberSource, projectTopic, { url: "https://paper.test/a", title: "Paper A", visibility: "space_shared", hoursAgo: 3 });
    await db.pool.query(`UPDATE source_items SET project_id=$2 WHERE id=$1`, [fromTopic, TEAM_PROJECT]);
    const teamTopic = await goal(TEAM, OWNER, "Agent collaboration");
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/a", title: "Paper A", reason: "My private reason", visibility: "space_shared", hoursAgo: 2 });
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/c", title: "Paper C", reason: "My private reason", visibility: "space_shared", hoursAgo: 1 });
    // The Member's own Library item, linked privately to the Project: theirs alone, never Project material for others.
    const mine = randomUUID();
    await db.pool.query(`INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
      VALUES ($1,$2,$3,'private','full',NULL,'external_url','My note B','https://paper.test/b','https://paper.test/b','h0','paper.test',now()-interval '4 hours',now(),'excerpt_saved','summary_only','{}'::jsonb,now()-interval '4 hours',now())`, [mine, TEAM, MEMBER]);
    await db.pool.query(`INSERT INTO source_item_private_project_links (id,space_id,project_id,source_item_id,user_id,created_at) VALUES ($1,$2,$3,$4,$5,now())`, [randomUUID(), TEAM, TEAM_PROJECT, mine, MEMBER]);
    // Another Project of the same Space gets nothing from this supply.
    const otherProject = randomUUID();
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Other','active',now(),now())`, [otherProject, TEAM, MEMBER]);

    const before = await reading(MEMBER, TEAM_PROJECT);
    expect(titles(before)).toEqual(["My note B", "Paper A"]);
    const granted = await post("/api/v1/me/information-center/supplies", "unified-supply", { goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT, conditions: { selection: "important", source_connection_ids: [teamSource] } });
    expect(granted.statusCode, granted.body).toBe(201);

    const page = await reading(MEMBER, TEAM_PROJECT);
    expect(titles(page)).toEqual(["My note B", "Paper A", "Paper C"]);
    const a = page.items.find(i => i.title === "Paper A")!;
    // One row for the address, keeping both reasons it is here: the Project topic and the supply, with who supplies it.
    expect(a.topics.map(t => t.goal_id)).toEqual([projectTopic]);
    expect(a.contributions).toEqual([expect.objectContaining({ kind: "project_supply", supplied_by: "Owner", summary: null, rationale: null })]);
    const c = page.items.find(i => i.title === "Paper C")!;
    expect(c).toMatchObject({ source_uri: "https://paper.test/c", summary: null, topics: [] });
    expect(JSON.stringify(page)).not.toMatch(/My private reason|Agent collaboration|Lab feed/);
    expect(page.items.find(i => i.title === "My note B")!.material_links).toEqual([expect.objectContaining({ kind: "private_link" })]);
    // Filters by why it is visible; a cursor belongs to its filter.
    expect(titles(await reading(MEMBER, TEAM_PROJECT, { origin: "supply" }))).toEqual(["Paper A", "Paper C"]);
    expect(titles(await reading(MEMBER, TEAM_PROJECT, { origin: "following" }))).toEqual(["Paper A"]);
    // A is also saved Project material (the Project topic stored it in the Project).
    expect(titles(await reading(MEMBER, TEAM_PROJECT, { origin: "material" }))).toEqual(["My note B", "Paper A"]);
    // Stable pages: each item once, in order, across cursors.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const next = await reading(MEMBER, TEAM_PROJECT, { limit: 1, ...(cursor ? { cursor } : {}) });
      seen.push(...next.items.map(i => i.title));
      cursor = next.next_cursor ?? undefined;
    } while (cursor);
    expect(seen).toEqual(["Paper C", "Paper A", "My note B"]);
    const first = await reading(MEMBER, TEAM_PROJECT, { limit: 1, origin: "supply" });
    await expect(reading(MEMBER, TEAM_PROJECT, { limit: 1, cursor: first.next_cursor! })).rejects.toMatchObject({ statusCode: 422 });

    // Private links stay their owner's: the supplier sees the supply but not B, and no Project-wide read admits B.
    expect(titles(await reading(OWNER, TEAM_PROJECT))).toEqual(["Paper A", "Paper C"]);
    expect(titles(await reading(MEMBER, TEAM_PROJECT, {}, false))).toEqual(["Paper A", "Paper C"]);
    // Multi-Project isolation, and an outsider reads nothing.
    expect(titles(await reading(MEMBER, otherProject))).toEqual([]);
    await expect(reading(OUTSIDER, TEAM_PROJECT)).rejects.toMatchObject({ statusCode: 404 });

    // Losing write access pauses supply at once; revocation stops it; the Project topic's A stays.
    await db.pool.query(`UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    expect(titles(await reading(MEMBER, TEAM_PROJECT))).toEqual(["My note B", "Paper A"]);
    await db.pool.query(`UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    expect(titles(await reading(MEMBER, TEAM_PROJECT))).toEqual(["My note B", "Paper A", "Paper C"]);
    as(OWNER, TEAM);
    expect((await post(`/api/v1/me/information-center/supplies/${granted.json().data.grant.id}/revoke`, "unified-stop")).statusCode).toBe(200);
    const after = await reading(MEMBER, TEAM_PROJECT);
    expect(titles(after)).toEqual(["My note B", "Paper A"]);
    expect(after.items.find(i => i.title === "Paper A")!.contributions).toEqual([]);
  });

  it("lets a Project conversation find supplied items through project.reading.* without unlocking more than the supply, and stops at revocation", async () => {
    if (!db.available) return;
    const teamTopic = await goal(TEAM, OWNER, "Agent collaboration");
    const supplied = await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/s", title: "Supplied S", reason: "My private reason", visibility: "space_shared" });
    const granted = await post("/api/v1/me/information-center/supplies", "tool-supply", { goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT, conditions: { selection: "important", source_connection_ids: [teamSource] } });
    expect(granted.statusCode, granted.body).toBe(201);
    const runId = randomUUID();
    await seedRun(db.pool, { id: runId, space: TEAM, owner: MEMBER, agent: randomUUID(), version: randomUUID() });
    await db.pool.query(`UPDATE runs SET instructed_by_user_id=owner_user_id,project_id=$2,visibility='private',status='running' WHERE id=$1`, [runId, TEAM_PROJECT]);
    const run = (await db.pool.query<RunRecord>(`SELECT * FROM runs WHERE id=$1`, [runId])).rows[0]!;
    const tools = new ProjectReadingTools(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), run);
    // The supply makes the item part of this Project's Reading, so it is found, not "not in this Project"...
    await expect(tools.records({ item_id: supplied })).rejects.toMatchObject({ statusCode: 404, message: expect.not.stringMatching(/not found in this Project Reading/) });
    // ...but a supply of title and address carries no retained body, so the model gets nothing listed or readable from it.
    expect((await tools.list({ origin: "supply" })).items).toEqual([]);
    expect(JSON.stringify(await tools.list({}))).not.toMatch(/My private reason|Agent collaboration/);
    // Before proposing another schedule the conversation sees, content-free, what already covers this Project.
    const projectTopic = await goal(TEAM, MEMBER, "Agents in Rainver", TEAM_PROJECT);
    const coverage = (await new ProjectMonitoringService(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri })).agentStatus({ spaceId: TEAM, userId: MEMBER }, TEAM_PROJECT)).existing_coverage;
    expect(coverage.project_topics.map(t => t.goal_id)).toEqual([projectTopic]);
    expect(coverage.member_supplies).toEqual([{ supplied_by: "Owner", selection: "important", state: "supplying", supplied_count: 1 }]);
    expect(JSON.stringify(coverage)).not.toMatch(/My private reason|Agent collaboration|Supplied S|paper\.test/);
    // Revoked: the item is no longer part of this Project's Reading at all.
    as(OWNER, TEAM);
    expect((await post(`/api/v1/me/information-center/supplies/${granted.json().data.grant.id}/revoke`, "tool-stop")).statusCode).toBe(200);
    await expect(tools.records({ item_id: supplied })).rejects.toMatchObject({ statusCode: 404, message: "Material not found in this Project Reading" });
  });

  it("lets a Project writer save chosen supplied items to the Project note with address, supplier and time; readers without write cannot", async () => {
    if (!db.available) return;
    const teamTopic = await goal(TEAM, OWNER, "Agent collaboration");
    await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/important", title: "Important [draft]", reason: "My private reason", visibility: "space_shared" });
    const granted = await post("/api/v1/me/information-center/supplies", "note-supply", { goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT, conditions: { selection: "important", source_connection_ids: [teamSource] } });
    expect(granted.statusCode, granted.body).toBe(201);
    // The same request the Project page sends: the supply read, then `knowledge.note.jot` with the traceable lines.
    const jot = (key: string, text: string) => app.inject({ method: "POST", url: "/api/v1/actions/knowledge.note.jot", headers: { "idempotency-key": key }, payload: { project_id: TEAM_PROJECT, text, link_type: "references" } });
    const notes = async () => (await db.pool.query(`SELECT object_id, plain_text FROM notes WHERE space_id=$1 AND role_project_id=$2 AND project_role='inbox'`, [TEAM, TEAM_PROJECT])).rows;
    as(MEMBER, TEAM);
    const [supplied] = (await supplyOf()).items;
    expect(supplied).toMatchObject({ url: "https://paper.test/important", supplied_by: "Owner" });
    const line = `- [Important draft](${supplied.url}) — Supplied by ${supplied.supplied_by_all.join(", ")} · collected ${supplied.collected_at}`;
    const text = `From members' follows\n${line}`;
    // A viewer reads the supply but cannot write the Project note; someone outside the Project cannot either.
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), TEAM, NEWCOMER]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, NEWCOMER]);
    await db.pool.query(`UPDATE source_connections SET consent_json=jsonb_set(consent_json,'{allowed_reader_user_ids}',$2::jsonb) WHERE id=$1`, [teamSource, JSON.stringify([MEMBER, NEWCOMER])]);
    as(NEWCOMER, TEAM);
    expect((await supplyOf()).items).toHaveLength(1);
    const viewer = await jot("note-viewer", text);
    expect([403, 404], viewer.body).toContain(viewer.statusCode);
    as(OUTSIDER, TEAM);
    const outsider = await jot("note-outsider", text);
    expect([403, 404], outsider.body).toContain(outsider.statusCode);
    expect(await notes()).toEqual([]);

    // The Project writer's save lands once, even when the lost answer is retried with the same key.
    as(MEMBER, TEAM);
    const saved = await jot("note-writer", text);
    expect(saved.statusCode, saved.body).toBe(201);
    expect((await jot("note-writer", text)).json().data.id).toBe(saved.json().data.id);
    const [note] = await notes();
    expect(note.object_id).toBe(saved.json().data.id);
    expect(note.plain_text).toContain("https://paper.test/important");
    expect(note.plain_text).toContain("Supplied by Owner");
    expect(note.plain_text).toContain(supplied.collected_at);
    // Only the pointer goes into the note: never the supplier's reason, topic or Source.
    expect(note.plain_text).not.toMatch(/My private reason|Agent collaboration|Lab feed/);
  });

  it("writes chosen Project Reading rows from one shareable copy re-checked in the write, never a private link, and refuses lost or stopped material", async () => {
    if (!db.available) return;
    const labels = { project_material: "Project material", project_topic: "Project topic", project_digest: "Project recommendation", supplied: "Supplied by {by}" };
    const save = (key: string, refs: string[][], user = MEMBER, surface?: string) => {
      as(user, TEAM);
      return app.inject({ method: "POST", url: "/api/v1/actions/knowledge.note.jot", headers: { "idempotency-key": key, ...(surface ? { "x-rainver-surface": surface } : {}) },
        payload: { project_id: TEAM_PROJECT, text: "From Project Reading", reading_materials: { items: refs.map(ids => ({ source_item_ids: ids })), labels } } });
    };
    const note = async () => (await db.pool.query(`SELECT plain_text FROM notes WHERE space_id=$1 AND role_project_id=$2 AND project_role='inbox'`, [TEAM, TEAM_PROJECT])).rows[0]?.plain_text as string | undefined;
    // Same address twice: the Project topic's copy (readable by every Project reader) and the Member's private copy
    // with a private title, linked only by them. The list may name the row by either copy.
    const projectTopic = await goal(TEAM, MEMBER, "Agents in Rainver", TEAM_PROJECT);
    const shared = await item(TEAM, MEMBER, memberSource, projectTopic, { url: "https://paper.test/a", title: "Paper A", visibility: "space_shared" });
    await db.pool.query(`UPDATE source_items SET project_id=$2 WHERE id=$1`, [shared, TEAM_PROJECT]);
    const mine = randomUUID();
    await db.pool.query(`INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,reading_initial_hash,source_domain,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
      VALUES ($1,$2,$3,'private','full',NULL,'external_url','My secret title','https://paper.test/a?token=secret','https://paper.test/a','h0','paper.test',now(),now(),'excerpt_saved','summary_only','{}'::jsonb,now(),now())`, [mine, TEAM, MEMBER]);
    await db.pool.query(`INSERT INTO source_item_private_project_links (id,space_id,project_id,source_item_id,user_id,created_at) VALUES ($1,$2,$3,$4,$5,now())`, [randomUUID(), TEAM, TEAM_PROJECT, mine, MEMBER]);
    // A private link alone is never shareable.
    const onlyMine = await save("rm-private", [[mine]]);
    expect(onlyMine.statusCode, onlyMine.body).toBe(409);
    expect(onlyMine.json().error.metadata).toMatchObject({ unavailable_items: [0] });
    expect(await note()).toBeUndefined();
    // The private copy first in the row: the line still comes from the shared copy alone.
    const saved = await save("rm-shared", [[mine, shared]]);
    expect(saved.statusCode, saved.body).toBe(201);
    expect((await save("rm-shared", [[mine, shared]])).json().data.id).toBe(saved.json().data.id);
    let text = (await note())!;
    // The Owner reads this copy only in summary, so its address stays out, as in their own Reading list.
    expect(text).toMatch(/\n- Paper A — Project material, Project topic · \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(text).not.toMatch(/secret/);
    // A reference mixing two addresses is not one chosen row.
    const other = await item(TEAM, MEMBER, memberSource, projectTopic, { url: "https://paper.test/z", title: "Paper Z", visibility: "space_shared" });
    await db.pool.query(`UPDATE source_items SET project_id=$2 WHERE id=$1`, [other, TEAM_PROJECT]);
    expect((await save("rm-mixed", [[shared, other]])).statusCode).toBe(409);
    // Only a person on a person's surface: an Agent run of the same command is refused before anything is written.
    const { loadSystemActionRegistry } = await import("../src/modules/systemActions/registry.js");
    const { noteLinkRegistrations } = await import("../src/modules/knowledge/noteLinkOperations.js");
    const { sessionActor } = await import("../src/modules/systemActions/operations/actor.js");
    const jotOp = noteLinkRegistrations(await loadSystemActionRegistry() as never).find(r => r.definition.id === "knowledge.note.jot")!;
    const agentActor = { ...sessionActor({ spaceId: TEAM, userId: MEMBER }), principal: { kind: "agent" as const, id: randomUUID() }, agent_id: randomUUID(), run_id: randomUUID(), surface: "agent_tool" as const };
    const agentRaw = { project_id: TEAM_PROJECT, text: "From Project Reading", reading_materials: { items: [{ source_item_ids: [shared] }], labels } };
    await expect(jotOp.authorize!(db.pool, agentRaw, agentActor, await jotOp.resolve(db.pool, agentRaw, agentActor))).rejects.toMatchObject({ code: "operation_policy_denied" });
    // Supply: written while it supplies; after the supplier stops, the same retried choice is refused, nothing written.
    const teamTopic = await goal(TEAM, OWNER, "Agent collaboration");
    const supplied = await item(TEAM, OWNER, teamSource, teamTopic, { url: "https://paper.test/s", title: "Supplied S", reason: "My private reason", visibility: "space_shared" });
    as(OWNER, TEAM);
    const granted = await post("/api/v1/me/information-center/supplies", "rm-supply", { goal_space_id: TEAM, goal_id: teamTopic, target_project_id: TEAM_PROJECT, conditions: { selection: "important", source_connection_ids: [teamSource] } });
    expect(granted.statusCode, granted.body).toBe(201);
    expect((await save("rm-supplied", [[supplied]])).statusCode).toBe(201);
    text = (await note())!;
    expect(text).toContain("[Supplied S](https://paper.test/s) — Supplied by Owner");
    expect(text).not.toMatch(/My private reason|Agent collaboration|Lab feed/);
    as(OWNER, TEAM);
    expect((await post(`/api/v1/me/information-center/supplies/${granted.json().data.grant.id}/revoke`, "rm-stop")).statusCode).toBe(200);
    const stale = await save("rm-after-stop", [[supplied]]);
    expect(stale.statusCode, stale.body).toBe(409);
    expect((await note())!.split("Supplied S").length).toBe(2);
    // A new Project reader who cannot read the shared copy makes it unshareable at once.
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'member','active',now(),now())`, [randomUUID(), TEAM, NEWCOMER]);
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), TEAM, TEAM_PROJECT, NEWCOMER]);
    expect((await save("rm-new-reader", [[shared]])).statusCode).toBe(409);
    // A viewer cannot write the note at all.
    expect([403, 404]).toContain((await save("rm-viewer", [[shared]], NEWCOMER)).statusCode);
  });

  it("never writes the Knowledge Base or reading state while reading", async () => {
    if (!db.available) return;
    const mine = await goal(PERSONAL, OWNER, "Agent memory");
    await item(PERSONAL, OWNER, personalSource, mine, { url: "https://paper.test/x", title: "X" });
    const count = async () => (await db.pool.query(`SELECT (SELECT count(*) FROM space_objects) + (SELECT count(*) FROM source_item_user_states) AS n`)).rows[0].n;
    const before = await count();
    await get("/api/v1/me/information-center/items?view=all");
    await get("/api/v1/me/information-center/follows");
    expect(await count()).toBe(before);
  });
});
