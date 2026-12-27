import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { loadRuntimeConfig as loadConfig } from "./support/runtimeConfig.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { informationCenterModule } from "../src/modules/informationCenter/index.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { backfillPerson, previewBackfillCounts, removeEntries, retainCollectedItems, retainSafely } from "../src/modules/informationCenter/library/intake.js";
import { sourceCaptureEvidence } from "../src/modules/sources/captureEvidence.js";
import { diffLines } from "../src/modules/informationCenter/library/diff.js";
import { searchLibrary } from "../src/modules/informationCenter/library/search.js";
import { favoriteMaterial } from "../src/modules/sources/deepReading/service.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { startMockUpstream } from "./support/mockUpstream.js";
import { fixtureServerGuard } from "./support/outboundGuard.js";

// Real-Postgres coverage for the personal Information Library: automatic retention of public personal-follow
// originals proven through the shared original gates, explicit retention of team-public material only, independence
// from follow/Project/Source lifecycle, the Space membership gate, versions by real capture time and dedup, merged
// results acted on whole, removal/block lifecycle, a read-only backfill preview, export egress, and intake transactions.

const PERSONAL = "1d000000-0000-4000-8000-000000000001";
const TEAM = "1d000000-0000-4000-8000-000000000002";
const OWNER = "1d000000-0000-4000-8000-000000000003";
const MEMBER = "1d000000-0000-4000-8000-000000000004";
const PERSONAL_PROJECT = "1d000000-0000-4000-8000-000000000005";
const TEAM_PROJECT = "1d000000-0000-4000-8000-000000000006";

const db = useTestDatabase(import.meta.filename, { max: 6 });
const config = () => loadConfig({ SERVER_DATABASE_URL: db.connectionUri });
let app: FastifyInstance;
let personalSource = "", teamSource = "", credentialed = "", thirdParty = "";

const DEADLINE_V1 = "Call for papers\nSubmissions open.\nDeadline: 1 March 2027.\nNotification in May.";
const DEADLINE_V2 = "Call for papers\nSubmissions open.\nDeadline: 15 March 2027.\nNotification in May.";

/** A Source whose current policy retains full text (what extraction needs), shared with the Space. */
async function source(space: string, owner: string, name: string, consent: Record<string, unknown> = { subject_user_ids: [owner] }, readers: string[] = []) {
  const id = await seedSourceConnection(db.pool, { spaceId: space, ownerUserId: owner, consent, readers, name });
  await db.pool.query(
    `UPDATE source_connections SET visibility='space_shared',capture_policy='extract_text',policy_json=policy_json||'{"retention_policy":"full_text"}'::jsonb WHERE id=$1`, [id]);
  return id;
}

let clock = Date.parse("2026-12-01T00:00:00Z");
const tick = () => new Date(clock += 60_000).toISOString();

/**
 * A captured original exactly as the extraction worker stores it: a succeeded extraction job of the item, a reader
 * Artifact written by that job with a deterministic extraction method, and an `extracted` original snapshot that
 * inherits the item's visibility, names the fetched address and records the Source's state at capture
 * (`source_capture`); it becomes the item's current body. Options forge what a proof must refuse.
 */
async function capture(space: string, itemId: string, text: string, input: { at?: string; method?: string; trust?: string; fetchedUrl?: string | null; provenance?: string; connectionId?: string | null; evidence?: false | Record<string, unknown>; jobItemId?: string } = {}) {
  const artifact = randomUUID(), snapshot = randomUUID(), job = randomUUID(), at = input.at ?? tick();
  const i = (await db.pool.query(`SELECT * FROM source_items WHERE id=$1`, [itemId])).rows[0];
  const connection = input.connectionId === undefined ? i.connection_id : input.connectionId;
  await db.pool.query(`INSERT INTO extraction_jobs(id,space_id,connection_id,source_item_id,job_type,status,metadata_json,created_at) VALUES($1,$2,$3,$4,'extract_text','succeeded','{}'::jsonb,$5)`,
    [job, space, connection, input.jobItemId ?? itemId, at]);
  const evidence = input.evidence === false ? undefined : { ...(await sourceCaptureEvidence(db.pool, space, connection)), ...(input.evidence ?? {}) };
  const metadata = { extraction_method: input.method ?? "structured_html_v1", reading_method: "extractor", job_id: job, ...(input.provenance ? { result_provenance: input.provenance } : {}) };
  await db.pool.query(
    `INSERT INTO artifacts (id,space_id,owner_user_id,artifact_type,title,content,canonical_format,mime_type,export_formats_json,visibility,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$6,'source_reader_document','body',$3,'reader_document_json','application/json','[]'::jsonb,$4,$5::jsonb,now(),now())`,
    [artifact, space, JSON.stringify({ plain_text: text, content_json: { type: "doc", content: [] } }), i.visibility, JSON.stringify(metadata), i.owner_user_id]);
  const fetched = input.fetchedUrl === undefined ? i.source_uri : input.fetchedUrl;
  await db.pool.query(
    `INSERT INTO source_snapshots (id,space_id,project_id,source_item_id,connection_id,snapshot_type,artifact_id,content_hash,source_uri,capture_method,trust_level,metadata_json,captured_at,created_at,updated_at,owner_user_id,visibility,access_level,reading_role)
     VALUES ($1,$2,$3,$4,$5,'extracted',$6,md5($7),$8,'full_text',$9,$10::jsonb,$11,$11,$11,$12,$13,'full','original')`,
    [snapshot, space, i.project_id, itemId, connection, artifact, text, i.source_uri, input.trust ?? "normal",
      JSON.stringify({ job_id: job, ...(fetched === null ? {} : { fetched_url: fetched }), ...(evidence ? { source_capture: evidence } : {}), ...(input.provenance ? { result_provenance: input.provenance } : {}) }), at, i.owner_user_id, i.visibility]);
  await db.pool.query(`UPDATE source_items SET extracted_artifact_id=$2 WHERE id=$1`, [itemId, artifact]);
  return snapshot;
}

async function item(space: string, owner: string, connection: string, input: { url: string; title: string; text?: string; visibility?: "private" | "space_shared"; projectId?: string }) {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_items (id,space_id,project_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,source_domain,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,'full',$6,'feed_entry',$7,$8,$8,'paper.test',now(),now(),'content_saved','full_text','{}'::jsonb,now(),now())`,
    [id, space, input.projectId ?? null, owner, input.visibility ?? "private", connection, input.title, input.url]);
  if (input.text !== undefined) await capture(space, id, input.text);
  return id;
}

async function goal(space: string, owner: string, projectId: string | null = null, status = "running") {
  const id = randomUUID();
  await db.pool.query(
    `INSERT INTO source_goals (id,space_id,owner_user_id,project_id,agent_id,runtime_profile_id,intent_json,budget_json,status,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'{"intent":"conferences","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,$7,now())`,
    [id, space, owner, projectId, randomUUID(), randomUUID(), status]);
  return id;
}

/** The follow holds the item (first association now, kept on repeats), then the collection's own intake runs. */
async function collect(space: string, goalId: string, connection: string, itemId: string) {
  await associate(space, goalId, connection, itemId);
  return withQueryableTransaction(db.pool, tx => retainCollectedItems(tx, { spaceId: space, itemIds: [itemId] }));
}

async function associate(space: string, goalId: string, connection: string, itemId: string) {
  await db.pool.query(`INSERT INTO source_goal_bindings (id,space_id,goal_id,source_connection_id,spec_json) VALUES ($1,$2,$3,$4,'{}'::jsonb) ON CONFLICT DO NOTHING`, [randomUUID(), space, goalId, connection]);
  const bound = (await db.pool.query(`SELECT id FROM source_goal_bindings WHERE goal_id=$1 AND source_connection_id=$2`, [goalId, connection])).rows[0].id;
  await db.pool.query(
    `INSERT INTO source_goal_items (id,space_id,goal_id,source_item_id,source_connection_id,binding_id,version_id,first_goal_run_id,last_goal_run_id,selection_status,associated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'v','r','r','unjudged',clock_timestamp()) ON CONFLICT (goal_id,source_item_id) DO UPDATE SET updated_at=now()`,
    [randomUUID(), space, goalId, itemId, connection, bound]);
}

const as = (userId: string, spaceId = PERSONAL) => __setAuthIdentityForTests({ spaceId, userId });
const get = async (url: string, status = 200) => {
  const response = await app.inject({ method: "GET", url });
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
};
const post = (url: string, payload: Record<string, unknown> = {}) =>
  app.inject({ method: "POST", url, headers: { "idempotency-key": randomUUID() }, payload });
type Entry = { id: string; title: string; url: string | null; basis: string; recollected_at: string | null; version_count: number; read_status: string; favorite: boolean; origins: { source_item_id: string; goal_id: string | null; project_id: string | null; project_name: string | null; source_name: string | null }[]; same_text_entry_ids: string[] };
const library = async (query = "") => (await get(`/api/v1/me/information-library${query}`)) as { entries: Entry[]; next_cursor: string | null; usage: { entries: number; versions: number; text_bytes: number; stored_bytes: number } };
const count = async (table: string) => (await db.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["content_access_logs", "information_library_origins", "information_library_versions", "information_library_bodies", "information_library_entries", "source_item_user_states", "source_goal_items", "source_goal_bindings", "source_goals", "extraction_jobs", "source_snapshots", "source_items", "artifacts", "source_channel_subscription_windows", "source_channel_user_subscriptions", "source_channels", "source_connections", "credentials", "operation_idempotency", "project_members", "projects", "space_memberships", "users", "spaces"], { cascade: true });
  const { now } = await seedSpaceOwnerProject(db.pool, { space: PERSONAL, owner: OWNER, project: PERSONAL_PROJECT, spaceType: "personal", spaceName: "Mine", ownerDisplayName: "Owner", projectName: "Applications" });
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Lab','team',$2,$2)`, [TEAM, now]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,'Member','active',$2,$2,'member@test.invalid','system')`, [MEMBER, now]);
  await db.pool.query(
    `INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',$5,$5),($4,$2,$6,'member','active',$5,$5)`,
    [randomUUID(), TEAM, MEMBER, randomUUID(), now, OWNER]);
  await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Lab project','active',$4,$4)`, [TEAM_PROJECT, TEAM, MEMBER, now]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'member','active',$5,$5)`, [randomUUID(), TEAM, TEAM_PROJECT, OWNER, now]);
  personalSource = await source(PERSONAL, OWNER, "Conference feed");
  teamSource = await source(TEAM, MEMBER, "Lab feed", { subject_user_ids: [MEMBER] }, [OWNER]);
  // The owner follows the team's shared feed, so its items reach their Reading (the Library-level item gate).
  const channel = randomUUID();
  await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'Lab feed','feed','active','daily',now(),now())`, [channel, TEAM, teamSource, MEMBER]);
  await db.pool.query(`INSERT INTO source_channel_user_subscriptions (id,space_id,source_channel_id,user_id,status,created_at,updated_at) VALUES ($1,$2,$3,$4,'subscribed','2026-01-01',now())`, [randomUUID(), TEAM, channel, OWNER]);
  credentialed = await source(PERSONAL, OWNER, "Paid feed");
  const credential = randomUUID();
  await db.pool.query(`INSERT INTO credentials (id,space_id,owner_user_id,name,credential_type,secret_ref,scopes_json,metadata_json,created_at,updated_at) VALUES ($1,$2,$3,'Paid','api_key','enc:x','[]'::jsonb,'{}'::jsonb,now(),now())`, [credential, PERSONAL, OWNER]);
  await db.pool.query(`UPDATE source_connections SET credential_id=$2 WHERE id=$1`, [credentialed, credential]);
  thirdParty = await source(PERSONAL, OWNER, "About someone", { subject_user_ids: [OWNER, MEMBER] });
  as(OWNER);
  app = buildModuleServer(config(), [informationCenterModule, systemActionsModule]);
});

afterEach(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
});

describe("Information Library (real PG)", () => {
  it("collects a real public page through the extraction worker, keeps it after the follow stops, and finds and opens it", async () => {
    if (!db.available) return;
    const upstream = await startMockUpstream((_request, response) => {
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><body><article><h1>Robotics call</h1><p>Submissions close on 3 April 2027.</p></article></body></html>");
    });
    try {
      const follow = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
      const url = `${upstream.baseUrl}/article`;
      const found = await item(PERSONAL, OWNER, personalSource, { url, title: "Robotics call" });
      // First materialization: the follow holds the item but there is no body yet, so nothing is retained.
      expect((await collect(PERSONAL, follow, personalSource, found)).entryIds).toEqual([]);
      const job = randomUUID();
      await db.pool.query(`INSERT INTO extraction_jobs(id,space_id,connection_id,source_item_id,job_type,status,metadata_json,created_at) VALUES($1,$2,$3,$4,'extract_text','pending','{}'::jsonb,now())`, [job, PERSONAL, personalSource, found]);
      const { SourceExtractionWorker } = await import("../src/modules/sources/extractionWorker.js");
      expect((await new SourceExtractionWorker(db.pool, config(), fixtureServerGuard).runPendingJob(job, PERSONAL)).status).toBe("succeeded");
      let list = await library();
      expect(list.entries.map(e => e.title)).toEqual(["Robotics call"]);
      // The default search finds the collected original once: the retained copy and the live item it came from.
      const found1 = (await get(`/api/v1/me/information-library/search?q=${encodeURIComponent("Robotics")}`)).results;
      expect(found1).toHaveLength(1);
      expect(found1[0]).toMatchObject({ freshness: "live", trust: "public_capture", url });
      expect(found1[0].retained).toHaveLength(1);
      expect(found1[0].live.map((c: { source_item_id: string }) => c.source_item_id)).toEqual([found]);
      await db.pool.query(`UPDATE source_goals SET status='deleted' WHERE id=$1`, [follow]);
      list = await library("?q=" + encodeURIComponent("3 April"));
      expect(list.entries).toHaveLength(1);
      // The stopped follow is no longer named; the original text still opens.
      expect(list.entries[0]!.origins[0]!.goal_id).toBeNull();
      const detail = await get(`/api/v1/me/information-library/entries/${list.entries[0]!.id}`);
      expect(detail.text).toContain("Submissions close on 3 April 2027.");
    } finally {
      await upstream.close();
    }
  });

  it("retains what a real connection scan of a local feed collects once its queued extraction runs, with no outside network", async () => {
    if (!db.available) return;
    const upstream = await startMockUpstream((request, response) => {
      if (request.url.startsWith("/feed")) {
        response.writeHead(200, { "content-type": "application/rss+xml" });
        response.end(`<?xml version="1.0"?><rss version="2.0"><channel><title>Local feed</title><item><title>Sensor networks call</title><link>${upstream.baseUrl}/article</link><guid>guid-sensor</guid><pubDate>Tue, 01 Dec 2026 09:00:00 GMT</pubDate><description>Short summary.</description></item></channel></rss>`);
        return;
      }
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<html><head><title>Sensor networks call</title></head><body><article><h1>Sensor networks call</h1><p>Abstracts are due on 9 May 2027.</p></article></body></html>");
    });
    try {
      // The person's own public Source, collected by the real RSS connector (only its key names the handler).
      await db.pool.query(`UPDATE source_connectors SET connector_key='rss' WHERE id=(SELECT pc.connector_id FROM source_connections sc JOIN source_provider_connectors pc ON pc.id=sc.provider_connector_id WHERE sc.id=$1)`, [personalSource]);
      // A Channel topic of that Source in their personal Space: the scan is its collection.
      const channel = randomUUID();
      await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,endpoint_url,status,fetch_frequency,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'Local feed','feed',$5,'active','daily',now(),now())`, [channel, PERSONAL, personalSource, OWNER, `${upstream.baseUrl}/feed`]);
      await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,intent_json,budget_json,status,legacy_channel_id,compatibility_json,updated_at)
        VALUES ($1,$2,$3,'{"intent":"Sensor networks"}','{}','running',$4,'{"scheduler_owner":"legacy"}',now())`, [randomUUID(), PERSONAL, OWNER, channel]);
      const scan = randomUUID();
      await db.pool.query(`INSERT INTO extraction_jobs (id,space_id,connection_id,job_type,status,metadata_json,created_at) VALUES ($1,$2,$3,'connection_scan','pending',$4::jsonb,now())`,
        [scan, PERSONAL, personalSource, JSON.stringify({ source_channel_id: channel })]);
      const { SourceExtractionWorker } = await import("../src/modules/sources/extractionWorker.js");
      const worker = new SourceExtractionWorker(db.pool, config(), fixtureServerGuard);
      const scanned = await worker.runPendingJob(scan, PERSONAL);
      expect(scanned.status, JSON.stringify((await db.pool.query(`SELECT error_code,error_message FROM extraction_jobs WHERE id=$1`, [scan])).rows)).toBe("succeeded");
      // The scan found the entry and queued its body extraction itself (run as the scan's child, or here if it waits).
      const queued = (await db.pool.query<{ id: string; status: string; source_item_id: string }>(
        `SELECT id,status,source_item_id FROM extraction_jobs WHERE space_id=$1 AND job_type='extract_text'`, [PERSONAL])).rows;
      expect(queued).toHaveLength(1);
      if (queued[0]!.status === "pending") expect((await worker.runPendingJob(queued[0]!.id, PERSONAL)).status).toBe("succeeded");
      expect((await db.pool.query(`SELECT status FROM extraction_jobs WHERE id=$1`, [queued[0]!.id])).rows[0].status).toBe("succeeded");
      // The extraction's own intake retained it, proven public through the capture it recorded.
      const [entry] = (await library()).entries;
      expect(entry).toMatchObject({ title: "Sensor networks call", url: `${upstream.baseUrl}/article`, basis: "follow" });
      expect((await get(`/api/v1/me/information-library/entries/${entry!.id}`)).text).toContain("Abstracts are due on 9 May 2027.");
      // Only the local upstream was contacted.
      expect(upstream.requests.map(r => r.url).sort()).toEqual(["/article", "/feed"]);
    } finally {
      await upstream.close();
    }
  });

  it("searches retained copies merged with live Project and personal material, each under its own gate, copying nothing", async () => {
    if (!db.available) return;
    // A refusal's body is read through the same helper (`.error`).
    const search = async (query: string, status = 200): Promise<Array<Record<string, any>> & { error?: string }> => {
      const body = await get(`/api/v1/me/information-library/search?${query}`, status);
      return status === 200 ? body.results as Array<Record<string, any>> : body;
    };
    const follow = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
    // A: a public original the personal follow retained.
    const kept = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/grant-a", title: "Grant call A", text: "Grant call A text" });
    await collect(PERSONAL, follow, personalSource, kept);
    // B: an older capture with no public proof: found and read under its own permission, never copied.
    const old = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/grant-b", title: "Grant call B" });
    await capture(PERSONAL, old, "Grant call B text", { evidence: false });
    await collect(PERSONAL, follow, personalSource, old);
    // C: a Project upload another member made, which the person reads as a Project member.
    const upload = randomUUID();
    await db.pool.query(
      `INSERT INTO source_items (id,space_id,project_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
       VALUES ($1,$2,$3,$4,'space_shared','full',$5,'file','Grant budget sheet',NULL,NULL,now(),now(),'content_saved','full_text','{}'::jsonb,now(),now())`,
      [upload, TEAM, TEAM_PROJECT, MEMBER, teamSource]);
    const entriesBefore = await count("information_library_entries");
    const all = await search("q=grant");
    const byTitle = new Map(all.map(r => [r.title, r]));
    expect([...byTitle.keys()].sort()).toEqual(["Grant budget sheet", "Grant call A", "Grant call B"]);
    expect(byTitle.get("Grant call A")).toMatchObject({ trust: "public_capture", freshness: "live" });
    expect(byTitle.get("Grant call A")!.retained).toHaveLength(1);
    expect(byTitle.get("Grant call B")).toMatchObject({ trust: "original_permission", retained: [] });
    expect(byTitle.get("Grant call B")!.live[0].reader_path).toContain(old);
    expect(byTitle.get("Grant budget sheet")!.live[0]).toMatchObject({ item_type: "file", project: { id: TEAM_PROJECT, name: "Lab project" }, full_access: true });
    // Searching copied nothing.
    expect(await count("information_library_entries")).toBe(entriesBefore);
    // Reading state, star and Reader progress of the shown copies carry over.
    await db.pool.query(`INSERT INTO source_item_user_states (id,space_id,source_item_id,user_id,read_status,favorite,created_at,updated_at) VALUES ($1,$2,$3,$4,'skimmed',true,now(),now())`, [randomUUID(), PERSONAL, old, OWNER]);
    await db.pool.query(`INSERT INTO reader_positions (id,space_id,user_id,document_type,document_id,content_hash,structure_hash,current_json,current_progress,current_client_at,furthest_progress,created_at,updated_at)
      VALUES ($1,$2,$3,'source_item',$4,'h','s','{}'::jsonb,0.4,now(),0.6,now(),now())`, [randomUUID(), PERSONAL, OWNER, old]);
    expect((await search("q=grant%20call%20b"))[0]).toMatchObject({ read_status: "skimmed", favorite: true, progress: 0.6 });
    // A Project view narrows both parts on the server; a Project the person does not read is refused, naming nothing.
    expect((await search(`q=grant&space_id=${TEAM}&project_id=${TEAM_PROJECT}`)).map(r => r.title)).toEqual(["Grant budget sheet"]);
    expect((await search(`q=grant&space_id=${PERSONAL}&project_id=${PERSONAL_PROJECT}`)).map(r => r.title).sort()).toEqual(["Grant call A"]);
    await search(`q=grant&project_id=${TEAM_PROJECT}`, 422);
    const elsewhere = randomUUID();
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Private','active',now(),now())`, [elsewhere, TEAM, MEMBER]);
    expect((await search(`q=grant&space_id=${TEAM}&project_id=${elsewhere}`, 404)).error).toBe("information_scope_unavailable");
    // Losing the Project removes its live material at once; losing the live item keeps the retained copy alone.
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    await db.pool.query(`UPDATE source_items SET deleted_at=now() WHERE id=$1`, [kept]);
    const after = await search("q=grant");
    expect(after.map(r => r.title).sort()).toEqual(["Grant call A", "Grant call B"]);
    expect(after.find(r => r.title === "Grant call A")).toMatchObject({ freshness: "retained", trust: "public_capture", live: [] });
    // Paging walks merged results by a keyset cursor; an altered cursor is refused.
    const first = await get(`/api/v1/me/information-library/search?q=grant&limit=1`);
    expect(first.results).toHaveLength(1);
    const second = await get(`/api/v1/me/information-library/search?q=grant&limit=1&cursor=${first.next_cursor}`);
    expect(second.results[0].key).not.toBe(first.results[0].key);
    expect(second.next_cursor).toBeNull();
    await get(`/api/v1/me/information-library/search?q=grant&cursor=bad`, 422);
    // Nobody else reads the person's retained copies or their personal material through search.
    as(MEMBER, TEAM);
    expect((await search("q=grant")).map(r => r.title)).not.toContain("Grant call A");
  });

  it("searches a summary copy by title alone, never its address or excerpt, and skips internal records and deleted Sources", async () => {
    if (!db.available) return;
    const search = async (q: string) => (await get(`/api/v1/me/information-library/search?q=${encodeURIComponent(q)}`)).results as Array<Record<string, any>>;
    const raw = async (input: { space: string; owner: string; connection: string; title: string; url?: string | null; excerpt?: string; project?: string | null; access?: "full" | "summary"; objectType?: string }) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,project_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,excerpt,source_object_type,source_object_id,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
         VALUES ($1,$2,$3,$4,'space_shared',$5,$6,'external_url',$7,$8,$8,$9,$10,$11,now(),now(),'content_saved','full_text','{}'::jsonb,now(),now())`,
        [id, input.space, input.project ?? null, input.owner, input.access ?? "full", input.connection, input.title, input.url ?? null, input.excerpt ?? null, input.objectType ?? null, input.objectType ? randomUUID() : null]);
      return id;
    };
    // A Project item the person reads only in summary, at the same address as one they read in full elsewhere.
    const summary = await raw({ space: TEAM, owner: MEMBER, connection: teamSource, project: TEAM_PROJECT, access: "summary", title: "Budget review", url: "https://paper.test/shared-address", excerpt: "secret excerpt words" });
    const full = await raw({ space: PERSONAL, owner: OWNER, connection: personalSource, title: "Shared address paper", url: "https://paper.test/shared-address" });
    const byTitle = await search("Budget review");
    expect(byTitle).toHaveLength(1);
    // Shown alone: no address, no merge with the full copy at the same address, no Reader link.
    expect(byTitle[0]).toMatchObject({ key: `item:${TEAM}:${summary}`, url: null, title: "Budget review" });
    expect(byTitle[0]!.live).toEqual([expect.objectContaining({ source_item_id: summary, full_access: false, reader_path: null, freshness: "live", trust: "original_permission" })]);
    // Its excerpt and address never match; the full copy matches by address and stays its own result.
    expect(await search("secret excerpt")).toEqual([]);
    const byAddress = await search("shared-address");
    expect(byAddress.map(r => r.live.map((c: { source_item_id: string }) => c.source_item_id))).toEqual([[full]]);
    expect(byAddress[0]!.url).toBe("https://paper.test/shared-address");
    // Internal records and items of a deleted Source are never searched.
    await raw({ space: PERSONAL, owner: OWNER, connection: personalSource, title: "Budget internal record", objectType: "activity_record" });
    const gone = await source(PERSONAL, OWNER, "Deleted feed");
    await raw({ space: PERSONAL, owner: OWNER, connection: gone, title: "Budget deleted source" });
    await db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`, [gone]);
    expect((await search("Budget")).map(r => r.title)).toEqual(["Budget review"]);
  });

  it("finds live text through full access, merges identical text at several addresses but not similar text, and reaches follows and subscribed Channels", async () => {
    if (!db.available) return;
    const search = async (q: string, extra = "") => (await get(`/api/v1/me/information-library/search?q=${encodeURIComponent(q)}${extra}`)).results as Array<Record<string, any>>;
    const body = "The quantum annealing workshop invites submissions on hybrid solvers. ".repeat(4);
    // Captured without public proof: read live under their own permission, never retained.
    const a = await item(PERSONAL, OWNER, personalSource, { url: "https://one.test/a", title: "Workshop A" });
    await capture(PERSONAL, a, body, { evidence: false });
    const b = await item(PERSONAL, OWNER, personalSource, { url: "https://two.test/b", title: "Mirror B" });
    await capture(PERSONAL, b, `  ${body.replaceAll(" ", "  ")}\n`, { evidence: false });
    const c = await item(PERSONAL, OWNER, personalSource, { url: "https://three.test/c", title: "Similar C" });
    await capture(PERSONAL, c, `${body} One more sentence.`, { evidence: false });
    const found = await search("hybrid solvers");
    // Identical normalized text is one result with both places; similar text stays separate.
    expect(found).toHaveLength(2);
    const merged = found.find(r => r.live.length === 2)!;
    expect(merged.key).toMatch(/^text:/);
    expect(merged.live.map((x: { source_item_id: string }) => x.source_item_id).sort()).toEqual([a, b].sort());
    expect(found.find(r => r.live.length === 1)!.live[0].source_item_id).toBe(c);
    expect(await count("information_library_entries")).toBe(0);

    // A retained copy found only by an older version's text still lists the live copy at its address.
    const follow = await goal(PERSONAL, OWNER);
    const kept = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/zebra", title: "Old call", text: "The zebra deadline was in May." });
    await collect(PERSONAL, follow, personalSource, kept);
    await capture(PERSONAL, kept, "The deadline moved to June.");
    const zebra = await search("zebra");
    expect(zebra).toHaveLength(1);
    expect(zebra[0]).toMatchObject({ freshness: "live", trust: "public_capture" });
    expect(zebra[0]!.retained).toEqual([expect.objectContaining({ freshness: "retained", trust: "public_capture" })]);
    expect(zebra[0]!.live.map((x: { source_item_id: string }) => x.source_item_id)).toEqual([kept]);

    // Team material with no Project reaches the person through their own follow there, or a Channel they subscribe to.
    const teamItem = async (title: string) => {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
         VALUES ($1,$2,$3,'space_shared','full',$4,'feed_entry',$5,$6,$6,now(),now(),'content_saved','full_text','{}'::jsonb,now(),now())`,
        [id, TEAM, MEMBER, teamSource, title, `https://lab.test/${id}`]);
      return id;
    };
    const followed = await teamItem("Lab seminar followed");
    const linked = await teamItem("Lab seminar linked");
    const unrelated = await teamItem("Lab seminar unrelated");
    await associate(TEAM, await goal(TEAM, OWNER), teamSource, followed);
    const channel = (await db.pool.query(`SELECT id FROM source_channels WHERE space_id=$1`, [TEAM])).rows[0].id;
    await db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,created_at,updated_at) VALUES ($1,$2,$3,$4,'active',now(),now(),now())`, [randomUUID(), TEAM, channel, linked]);
    const seminar = (await search("Lab seminar")).flatMap(r => r.live.map((x: { source_item_id: string }) => x.source_item_id)).sort();
    expect(seminar).toEqual([followed, linked].sort());
    expect(seminar).not.toContain(unrelated);
    // Leaving the subscription removes that live copy at once.
    await db.pool.query(`UPDATE source_channel_user_subscriptions SET status='dismissed' WHERE source_channel_id=$1`, [channel]);
    expect((await search("Lab seminar")).flatMap(r => r.live.map((x: { source_item_id: string }) => x.source_item_id))).toEqual([followed]);
  });

  it("pages long addresses with bounded keys and refuses malformed cursors with 422, never 500", async () => {
    if (!db.available) return;
    const long = (n: number) => `https://paper.test/${n}/${"segment-".repeat(200)}`;
    for (const n of [1, 2, 3]) {
      const id = randomUUID();
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
         VALUES ($1,$2,$3,'private','full',$4,'feed_entry',$5,$6,$6,now() + ($7 || ' minutes')::interval,now() + ($7 || ' minutes')::interval,'content_saved','full_text','{}'::jsonb,now(),now())`,
        [id, PERSONAL, OWNER, personalSource, `Long address ${n}`, long(n), String(n)]);
    }
    const keys: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await get(`/api/v1/me/information-library/search?q=Long%20address&limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      keys.push(...page.results.map((r: { key: string }) => r.key));
      cursor = page.next_cursor;
    } while (cursor);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(3);
    expect(keys.every(k => k.startsWith("urlh:") && k.length < 100)).toBe(true);
    const bad = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    for (const cursor of [bad(["1", "url:x"]), bad(["2026-13-40T00:00:00Z", "url:x"]), bad(["2026-12-01T00:00:00Z", "x".repeat(2000)]), bad({ at: 1 }),
      // An impossible UTC offset or a NUL in the key would make PostgreSQL fail the bind: refused as 422, never a 500.
      bad(["2026-12-20 09:30:00+99:99", "url:x"]), bad(["2026-12-20 09:30:00+15", "url:x"]), bad(["2026-12-20 09:30:00-14:30", "url:x"]),
      bad(["2026-12-20 09:30:00+08:00", "url:\u0000x"])]) {
      expect((await get(`/api/v1/me/information-library/search?q=Long&cursor=${cursor}`, 422)).error).toBe("information_library_cursor_invalid");
    }
  });

  /** The page statement of one search, with what it was sent. */
  const pageStatement = async (user: string, query: Record<string, string>) => {
    const sent: { sql: string; params: unknown[] }[] = [];
    const recording = { query: (sql: string, params: unknown[] = []) => { sent.push({ sql, params }); return db.pool.query(sql, params); } } as unknown as Parameters<typeof searchLibrary>[0];
    const list = await searchLibrary(recording, user, query);
    return { list, page: sent.find(s => s.sql.includes("merged AS"))! };
  };

  it("finds for each person exactly what they may read, the same rows with and without the planner fence", async () => {
    if (!db.available) return;
    const ADMIN = "1d000000-0000-4000-8000-000000000011", STRANGER = "1d000000-0000-4000-8000-000000000012";
    for (const [id, name] of [[ADMIN, "Admin"], [STRANGER, "Stranger"]]) {
      await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source) VALUES ($1,$2,'active',now(),now(),$3,'system')`, [id, name, `${name!.toLowerCase()}@test.invalid`]);
    }
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'admin','active',now(),now())`, [randomUUID(), TEAM, ADMIN]);
    // The Space's administrator oversees content in full; the library still searches only what reaches a person themselves.
    await db.pool.query(`UPDATE spaces SET oversight_mode='full' WHERE id=$1`, [TEAM]);
    const text = "Fence notes on collaborative telescopes and their shared calendars. ".repeat(4);
    const names = new Map<string, string>();
    let minute = 0;
    const add = async (name: string, space: string, owner: string, connection: string, input: { title: string; text?: string; project?: string; visibility?: "private" | "space_shared"; summary?: boolean }) => {
      const id = await item(space, owner, connection, { url: `https://fence.test/${name}`, title: input.title, projectId: input.project, visibility: input.visibility ?? "space_shared" });
      if (input.text) await capture(space, id, input.text, { evidence: false });
      await db.pool.query(`UPDATE source_items SET access_level=$2,last_seen_at=timestamptz '2026-12-01T00:00:00Z' + $3 * interval '1 minute' WHERE id=$1`, [id, input.summary ? "summary" : "full", minute++]);
      names.set(id, name);
      return id;
    };
    const withdrawn = await source(TEAM, MEMBER, "Withdrawn feed", { subject_user_ids: [MEMBER] }, [OWNER]);
    await add("project", TEAM, MEMBER, teamSource, { title: "Fence project paper", project: TEAM_PROJECT });
    await add("project-text", TEAM, MEMBER, teamSource, { title: "Body only", project: TEAM_PROJECT, text });
    await add("project-summary", TEAM, MEMBER, teamSource, { title: "Fence summary", project: TEAM_PROJECT, summary: true });
    await add("summary-text", TEAM, MEMBER, teamSource, { title: "Hidden words", project: TEAM_PROJECT, summary: true, text });
    await add("member-private", TEAM, MEMBER, teamSource, { title: "Fence private", visibility: "private" });
    await add("withdrawn", TEAM, MEMBER, withdrawn, { title: "Fence withdrawn", project: TEAM_PROJECT });
    await add("owner-elsewhere", PERSONAL, OWNER, personalSource, { title: "Fence elsewhere", visibility: "private" });
    await add("owner-same-text", PERSONAL, OWNER, personalSource, { title: "Mirror", visibility: "private", text });
    const found = async (user: string, query: Record<string, string>) => {
      const { list, page } = await pageStatement(user, query);
      const plain = page.sql.replaceAll(" OFFSET 0", "");
      expect(plain).not.toBe(page.sql);
      expect((await db.pool.query(page.sql, page.params)).rows).toEqual((await db.pool.query(plain, page.params)).rows);
      return { list, names: list.results.map(r => r.live.map(copy => names.get(copy.source_item_id)).sort().join("+")) };
    };
    const seen = async (user: string, query: Record<string, string> = {}) => (await found(user, { q: "fence", ...query })).names.sort();
    // The author of the team's material; a Project member; the overseeing administrator; someone outside the Space.
    // A summary copy is found by its title for a reader, never by its text; its own author reads it in full.
    expect(await seen(MEMBER)).toEqual(["member-private", "project", "project-summary", "project-text+summary-text", "withdrawn"]);
    expect(await seen(OWNER)).toEqual(["owner-elsewhere", "owner-same-text+project-text", "project", "project-summary", "withdrawn"]);
    expect(await seen(ADMIN)).toEqual([]);
    expect(await seen(STRANGER)).toEqual([]);
    // One Space, and one Project of it.
    expect(await seen(OWNER, { space_id: TEAM })).toEqual(["project", "project-summary", "project-text", "withdrawn"]);
    expect(await seen(OWNER, { space_id: PERSONAL })).toEqual(["owner-elsewhere", "owner-same-text"]);
    expect(await seen(OWNER, { space_id: TEAM, project_id: TEAM_PROJECT })).toEqual(["project", "project-summary", "project-text", "withdrawn"]);
    // Page by page, the same results in the same order as in one go.
    const whole = (await found(OWNER, { q: "fence" })).list.results.map(r => r.key);
    const paged: string[] = [];
    for (let cursor: string | null = null, page = 0; page < 10; page++) {
      const step: { list: Awaited<ReturnType<typeof searchLibrary>> } = await found(OWNER, { q: "fence", limit: "2", ...(cursor ? { cursor } : {}) });
      paged.push(...step.list.results.map(r => r.key));
      cursor = step.list.next_cursor;
      if (!cursor) break;
    }
    expect(paged).toEqual(whole);
    // The Source's owner narrows its consent to themselves, then removes it.
    await db.pool.query(`UPDATE source_connections SET consent_json=consent_json||'{"allowed_reader_user_ids":[]}'::jsonb WHERE id=$1`, [withdrawn]);
    expect(await seen(OWNER)).not.toContain("withdrawn");
    expect(await seen(MEMBER)).toContain("withdrawn");
    await db.pool.query(`UPDATE source_connections SET deleted_at=now() WHERE id=$1`, [withdrawn]);
    expect(await seen(MEMBER)).not.toContain("withdrawn");
    // Leaving the Space takes its material away at once.
    await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    expect(await seen(OWNER)).toEqual(["owner-elsewhere", "owner-same-text"]);
  });

  it("finds the words of a text however their accents and spaces are typed, and a title as it is written", async () => {
    if (!db.available) return;
    const add = async (title: string, text: string) => {
      const id = await item(PERSONAL, OWNER, personalSource, { url: `https://typed.test/${randomUUID()}`, title, visibility: "private" });
      await capture(PERSONAL, id, text);
    };
    await add("Menu", "The caf\u00e9   opens\nat noon. ".repeat(3));
    await add("Two  spaces and a cafe\u0301", "Nothing of it here.");
    const titles = async (q: string, more: Record<string, string> = {}) => (await searchLibrary(db.pool, OWNER, { q, ...more })).results.map(result => result.title);
    for (const typed of ["caf\u00e9 opens at", "cafe\u0301 opens at", "caf\u00e9  opens\u00a0 at"]) {
      expect(await titles(typed), typed).toEqual(["Menu"]);
      expect(await titles(typed, { match: "text" }), typed).toEqual(["Menu"]);
    }
    expect(await titles("Two  spaces and a cafe\u0301")).toEqual(["Two  spaces and a cafe\u0301"]);
  });

  it("filters My library by the words of a text however their accents and spaces are typed, and by a title as it is written", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const add = async (title: string, text: string) => {
      const id = await item(PERSONAL, OWNER, personalSource, { url: `https://typed.test/${randomUUID()}`, title });
      await capture(PERSONAL, id, text);
      await collect(PERSONAL, follow, personalSource, id);
      return id;
    };
    const menu = await add("Menu", "The caf\u00e9   opens\nat noon. ".repeat(3));
    await add("Two  spaces and a cafe\u0301", "Nothing of it here.");
    const titles = async (q: string) => (await library(`?q=${encodeURIComponent(q)}`)).entries.map(entry => entry.title);
    for (const typed of ["caf\u00e9 opens at", "cafe\u0301 opens at", "caf\u00e9  opens\u00a0 at"]) expect(await titles(typed), typed).toEqual(["Menu"]);
    expect(await titles("Two  spaces and a cafe\u0301")).toEqual(["Two  spaces and a cafe\u0301"]);
    expect(await titles("100%")).toEqual([]);
    // Nor does the search miss them in a copy that only the library still has.
    await capture(PERSONAL, menu, "Closed for the winter.");
    for (const typed of ["caf\u00e9 opens at", "cafe\u0301 opens at"]) expect((await searchLibrary(db.pool, OWNER, { q: typed })).results.map(result => result.title), typed).toEqual(["Menu"]);
  });

  it("with match=text finds only the words of texts that a person reads in full, in the Space or Project asked about", async () => {
    if (!db.available) return;
    const text = "Notes on collaborative telescopes and their shared calendars. ".repeat(4);
    const add = async (space: string, owner: string, connection: string, title: string, input: { project?: string; private?: boolean; text?: string; summary?: boolean } = {}) => {
      const id = await item(space, owner, connection, { url: `https://text.test/${title.replaceAll(" ", "-")}`, title, projectId: input.project, visibility: input.private ? "private" : "space_shared" });
      if (input.text) await capture(space, id, input.text);
      if (input.summary) await db.pool.query(`UPDATE source_items SET access_level='summary' WHERE id=$1`, [id]);
      return id;
    };
    await add(TEAM, MEMBER, teamSource, "Telescopes by title alone", { project: TEAM_PROJECT });
    await add(TEAM, MEMBER, teamSource, "In the Project", { project: TEAM_PROJECT, text });
    await add(TEAM, MEMBER, teamSource, "Summary alone", { project: TEAM_PROJECT, summary: true, text: `${text} Kept to its author.` });
    await add(TEAM, MEMBER, teamSource, "Private to its author", { private: true, text: `${text} Private.` });
    const linked = await add(TEAM, OWNER, teamSource, "Linked by its owner", { private: true, text: `${text} Linked.` });
    await db.pool.query(`INSERT INTO source_item_private_project_links (id,space_id,project_id,source_item_id,user_id,created_at) VALUES ($1,$2,$3,$4,$5,now())`, [randomUUID(), TEAM, TEAM_PROJECT, linked, OWNER]);
    // One that the person's library keeps: found here by its live copy, never as a kept one.
    const kept = await add(PERSONAL, OWNER, personalSource, "Kept in my library", { private: true, text: `${text} Kept.` });
    await collect(PERSONAL, await goal(PERSONAL, OWNER), personalSource, kept);
    const found = async (user: string, query: Record<string, string> = {}) => (await searchLibrary(db.pool, user, { q: "telescopes", match: "text", ...query })).results;
    const titles = async (user: string, query?: Record<string, string>) => (await found(user, query)).map(result => result.title).sort();
    const project = { space_id: TEAM, project_id: TEAM_PROJECT };
    expect(await titles(OWNER)).toEqual(["In the Project", "Kept in my library", "Linked by its owner"]);
    expect(await titles(OWNER, { space_id: TEAM })).toEqual(["In the Project", "Linked by its owner"]);
    expect(await titles(OWNER, project)).toEqual(["In the Project", "Linked by its owner"]);
    expect(await titles(MEMBER, project)).toEqual(["In the Project", "Summary alone"]);
    expect(await titles(MEMBER, { space_id: TEAM })).toEqual(["In the Project", "Private to its author", "Summary alone"]);
    expect((await found(OWNER)).every(result => !result.retained.length && result.live.every(copy => copy.reader_path))).toBe(true);
    // Linked material opens in the Project it was found in.
    const opened = (await found(OWNER, project)).find(result => result.title === "Linked by its owner")!.live[0]!;
    expect(opened).toMatchObject({ project: { id: TEAM_PROJECT, name: "Lab project" } });
    expect(opened.reader_path).toContain(`projectId=${TEAM_PROJECT}`);
    await expect(found(OWNER, { space_id: PERSONAL, project_id: TEAM_PROJECT })).rejects.toMatchObject({ statusCode: 404 });
    // The same search over titles, addresses and kept copies stays as it was.
    expect((await searchLibrary(db.pool, OWNER, { q: "telescopes", ...project })).results.map(result => result.title).sort()).toEqual(["In the Project", "Telescopes by title alone"]);
    // Leaving the Project, then the Space.
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    expect(await titles(OWNER, { space_id: TEAM })).toEqual(["Linked by its owner"]);
    await expect(found(OWNER, project)).rejects.toMatchObject({ statusCode: 404 });
    await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    expect(await titles(OWNER)).toEqual(["Kept in my library"]);
  });

  it("plans the permission checks of a search once per copy, not once per mention of what they decide", async () => {
    if (!db.available) return;
    const { page } = await pageStatement(OWNER, { q: "fence" });
    const subplans = async (sql: string) => {
      const plan = JSON.stringify((await db.pool.query(`EXPLAIN (FORMAT JSON) ${sql}`, page.params)).rows);
      return new Set(plan.match(/"Subplan Name":"[^"]+"/g) ?? []).size;
    };
    const fenced = await subplans(page.sql), merged = await subplans(page.sql.replaceAll(" OFFSET 0", ""));
    expect(fenced).toBeLessThan(merged / 2);
  });

  it("reads a kept copy in a Project view through that Project only: its origins and way back, a lost Project refused, a wider result marked", async () => {
    if (!db.available) return;
    const inProject = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
    const elsewhereProject = randomUUID();
    await db.pool.query(`INSERT INTO projects (id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES ($1,$2,$3,'Elsewhere','active',now(),now())`, [elsewhereProject, PERSONAL, OWNER]);
    const elsewhere = await goal(PERSONAL, OWNER, elsewhereProject);
    const both = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/both", title: "Both Projects", text: "Kept in two Projects" });
    await collect(PERSONAL, inProject, personalSource, both);
    await collect(PERSONAL, elsewhere, personalSource, both);
    const only = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/only", title: "Only here", text: "Kept in one Project" });
    await collect(PERSONAL, inProject, personalSource, only);
    const scope = `space_id=${PERSONAL}&project_id=${PERSONAL_PROJECT}`;
    const listed = (await library(`?${scope}`)).entries as Array<Entry & { scope_partial: boolean }>;
    const wide = listed.find(e => e.title === "Both Projects")!, narrow = listed.find(e => e.title === "Only here")!;
    // Only this Project's origins are named; the result that reaches another Project says so.
    expect(wide.origins.map(o => o.project_id)).toEqual([PERSONAL_PROJECT]);
    expect(wide.scope_partial).toBe(true);
    expect(narrow.scope_partial).toBe(false);
    expect((await library("")).entries.every(e => (e as Entry & { scope_partial: boolean }).scope_partial === false)).toBe(true);
    const detail = await get(`/api/v1/me/information-library/entries/${wide.id}?${scope}`);
    expect(detail.entry.origins.map((o: { project_name: string }) => o.project_name)).toEqual(["Applications"]);
    expect(detail.live_reader_path).toContain(`projectId=${PERSONAL_PROJECT}`);
    // An entry with no origin in the Project is not found there; a Project the person no longer reads refuses.
    const other = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/other", title: "Other Project", text: "Kept elsewhere only" });
    await collect(PERSONAL, elsewhere, personalSource, other);
    const otherId = (await library("?q=Other%20Project")).entries[0]!.id;
    await get(`/api/v1/me/information-library/entries/${otherId}?${scope}`, 404);
    await get(`/api/v1/me/information-library/entries/${otherId}?project_id=${PERSONAL_PROJECT}`, 422);
    await db.pool.query(`UPDATE projects SET status='deleted', deleted_at=now() WHERE id=$1`, [PERSONAL_PROJECT]).catch(async () => {
      await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [PERSONAL_PROJECT]);
    });
    as(MEMBER, TEAM);
    expect((await get(`/api/v1/me/information-library/entries/${wide.id}?${scope}`, 404)).error).toBe("information_scope_unavailable");
  });

  it("represents a merged result in a Project view by that Project's own copy, so its detail opens there; project_id needs space_id", async () => {
    if (!db.available) return;
    const inProject = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
    const outside = await goal(PERSONAL, OWNER);
    // The same text reached the library first at another address outside the Project, then through the Project.
    const mirror = await item(PERSONAL, OWNER, personalSource, { url: "https://mirror.test/call", title: "Mirror outside", text: DEADLINE_V2 });
    await collect(PERSONAL, outside, personalSource, mirror);
    const cfp = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/call", title: "Call in the Project", text: DEADLINE_V2 });
    await collect(PERSONAL, inProject, personalSource, cfp);
    const [everywhere] = (await library("")).entries;
    expect(everywhere!.title).toBe("Mirror outside");
    const scope = `space_id=${PERSONAL}&project_id=${PERSONAL_PROJECT}`;
    const [shown] = (await library(`?${scope}`)).entries as Array<Entry & { scope_partial: boolean }>;
    // The Project's own copy represents it: its title and address, never the other place's; the group stays whole.
    expect(shown).toMatchObject({ title: "Call in the Project", url: "https://paper.test/call", scope_partial: true });
    expect(shown!.same_text_entry_ids).toHaveLength(1);
    expect(shown!.origins.map(o => o.project_id)).toEqual([PERSONAL_PROJECT]);
    expect(JSON.stringify(shown)).not.toContain("mirror.test");
    const detail = await get(`/api/v1/me/information-library/entries/${shown!.id}?${scope}`);
    expect(detail.entry.title).toBe("Call in the Project");
    expect(detail.live_reader_path).toContain(`projectId=${PERSONAL_PROJECT}`);
    // A Project named without its Space is refused on the list as on the detail.
    expect((await get(`/api/v1/me/information-library?project_id=${PERSONAL_PROJECT}`, 422)).error).toBe("information_library_query_invalid");
  });

  it("keeps public personal-follow originals unread and unstarred, independent of the follow, Project and Source", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
    const kept = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/cfp", title: "CFP 2027", text: DEADLINE_V1 });
    const paid = await item(PERSONAL, OWNER, credentialed, { url: "https://paper.test/paid", title: "Paid", text: "Paid text" });
    const other = await item(PERSONAL, OWNER, thirdParty, { url: "https://paper.test/person", title: "About a person", text: "Personal data" });
    for (const id of [kept, paid, other]) await collect(PERSONAL, follow, id === kept ? personalSource : id === paid ? credentialed : thirdParty, id);
    let list = await library();
    expect(list.entries.map(e => e.title)).toEqual(["CFP 2027"]);
    expect(list.entries[0]!).toMatchObject({ basis: "follow", read_status: "unread", version_count: 1 });
    expect(list.entries[0]!.origins[0]).toMatchObject({ source_item_id: kept, goal_id: follow, project_id: PERSONAL_PROJECT, project_name: "Applications", source_name: "Conference feed" });
    expect(await count("activity_records")).toBe(0);

    // Stop the follow, archive the Project, delete the Source and its item: the retained original stays readable,
    // and the labels of what the owner no longer reads are withheld.
    await db.pool.query(`UPDATE source_goals SET status='deleted' WHERE id=$1`, [follow]);
    await db.pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [PERSONAL_PROJECT]);
    await db.pool.query(`UPDATE source_connections SET deleted_at=now(), status='archived' WHERE id=$1`, [personalSource]);
    await db.pool.query(`UPDATE source_items SET deleted_at=now() WHERE id=$1`, [kept]);
    list = await library("?q=" + encodeURIComponent("1 March"));
    expect(list.entries.map(e => e.id)).toHaveLength(1);
    expect(list.entries[0]!.origins[0]).toMatchObject({ goal_id: null, source_name: null });
    const detail = await get(`/api/v1/me/information-library/entries/${list.entries[0]!.id}`);
    expect(detail.text).toBe(DEADLINE_V1);
    expect(detail.live_reader_path).toBeNull();

    as(MEMBER, TEAM);
    expect((await library()).entries).toHaveLength(0);
    await get(`/api/v1/me/information-library/entries/${list.entries[0]!.id}`, 404);
  });

  it("refuses what it cannot prove public: unreliable or Agent text, credentialed URLs, other schemes, private uploads", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const cases: [string, (id: string) => Promise<unknown>][] = [
      ["https://paper.test/agent", id => capture(PERSONAL, id, "Agent text", { method: "agent_provided_v1" })],
      ["https://paper.test/unverified", id => capture(PERSONAL, id, "Unverified", { provenance: "agent_provided_unverified" })],
      ["https://paper.test/untrusted", id => capture(PERSONAL, id, "Untrusted", { trust: "untrusted" })],
      ["https://paper.test/signed?token=abc", id => capture(PERSONAL, id, "Signed")],
      ["https://paper.test/redirected", id => capture(PERSONAL, id, "Redirected", { fetchedUrl: "https://cdn.test/x?X-Amz-Signature=1" })],
      ["ftp://paper.test/file", id => capture(PERSONAL, id, "Ftp")],
      ["https://user:pw@paper.test/login", id => capture(PERSONAL, id, "Login")],
    ];
    for (const [url, body] of cases) {
      const id = await item(PERSONAL, OWNER, personalSource, { url, title: url });
      await body(id);
      await collect(PERSONAL, follow, personalSource, id);
    }
    // A Source whose current policy no longer retains full text, and a private upload, are refused too.
    const narrowed = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/narrowed", title: "Narrowed", text: "Narrowed" });
    await db.pool.query(`UPDATE source_connections SET policy_json=policy_json||'{"retention_policy":"metadata_only"}'::jsonb WHERE id=$1`, [personalSource]);
    await collect(PERSONAL, follow, personalSource, narrowed);
    await db.pool.query(`UPDATE source_connections SET policy_json=policy_json||'{"retention_policy":"full_text"}'::jsonb WHERE id=$1`, [personalSource]);
    const upload = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/upload", title: "Upload", text: "Uploaded file" });
    await db.pool.query(`UPDATE source_items SET item_type='file' WHERE id=$1`, [upload]);
    await collect(PERSONAL, follow, personalSource, upload);
    expect((await library()).entries).toEqual([]);
    // A genuine public original next to them still enters.
    await collect(PERSONAL, follow, personalSource, await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/ok", title: "OK", text: "Public" }));
    expect((await library()).entries.map(e => e.title)).toEqual(["OK"]);
  });

  it("proves the snapshot's own Source, job and capture-time state: another Source's fetch of the same address never enters", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const url = "https://paper.test/shared-address";
    const cases: [string, Parameters<typeof capture>[3]][] = [
      // Public Source A made the item; a credentialed Source B's fetch of the same address wrote its body.
      ["credentialed fetch", { connectionId: credentialed }],
      // The third-party-subject Source's fetch, with its own (non-public) capture evidence.
      ["third-party fetch", { connectionId: thirdParty }],
      ["no recorded Source state", { evidence: false }],
      ["Source not public at capture", { evidence: { public: false } }],
      ["evidence of another Source", { evidence: { connection_id: credentialed } }],
      ["owner changed since capture", { evidence: { owner_user_id: MEMBER } }],
      ["no fetched address", { fetchedUrl: null }],
      ["empty fetched address", { fetchedUrl: "" }],
      ["another item's job", { jobItemId: "decoy" }],
      ["no connection", { connectionId: null }],
    ];
    const decoy = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/decoy", title: "decoy" });
    for (const [label, forged] of cases) {
      if (forged?.jobItemId === "decoy") forged.jobItemId = decoy;
      const id = await item(PERSONAL, OWNER, personalSource, { url: `${url}/${encodeURIComponent(label)}`, title: label });
      await capture(PERSONAL, id, `Body ${label}`, forged);
      await collect(PERSONAL, follow, personalSource, id);
    }
    expect((await library()).entries).toEqual([]);
    // An ordinary public capture through the item's own Source still enters, and so does a later good capture of a
    // previously refused item.
    const ok = await item(PERSONAL, OWNER, personalSource, { url, title: "Public", text: "Public body" });
    await collect(PERSONAL, follow, personalSource, ok);
    const retry = (await db.pool.query(`SELECT id FROM source_items WHERE title='credentialed fetch'`)).rows[0].id;
    await capture(PERSONAL, retry, "Now fetched publicly");
    await collect(PERSONAL, follow, personalSource, retry);
    expect((await library()).entries.map(e => e.title).sort()).toEqual(["Public", "credentialed fetch"]);
  });

  it("keeps a merged result whole under filters, refuses a stale scope with the current one, and hides archived Source names", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER, PERSONAL_PROJECT);
    const other = await goal(PERSONAL, OWNER);
    const cfp = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/cfp", title: "Robotics CFP", text: DEADLINE_V2 });
    const mirror = await item(PERSONAL, OWNER, personalSource, { url: "https://mirror.test/x", title: "Mirror", text: DEADLINE_V2 });
    await collect(PERSONAL, follow, personalSource, cfp);
    await collect(PERSONAL, other, personalSource, mirror);
    // Only the CFP matches the search and the Project filter, yet the listed result names its whole group.
    for (const query of ["?q=Robotics", `?space_id=${PERSONAL}&project_id=${PERSONAL_PROJECT}`]) {
      const [shown] = (await library(query)).entries;
      expect([shown!.id, ...shown!.same_text_entry_ids]).toHaveLength(2);
    }
    // A Project's view counts only the copies that came through that Project, never the whole library.
    const extra = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/elsewhere", title: "Elsewhere", text: "Another body entirely" });
    await collect(PERSONAL, other, personalSource, extra);
    expect((await library("")).usage.entries).toBe(3);
    const projectUsage = (await library(`?space_id=${PERSONAL}&project_id=${PERSONAL_PROJECT}`)).usage;
    expect(projectUsage).toMatchObject({ entries: 1, versions: 1 });
    expect(projectUsage.text_bytes).toBeLessThan((await library("")).usage.text_bytes);
    const [shown] = (await library("?q=Robotics")).entries;
    const whole = [shown!.id, ...shown!.same_text_entry_ids];
    // A stale scope is refused with the current one (only the owner's own entries), so the page can reconfirm.
    const stale = await post(`/api/v1/me/information-library/entries/${shown!.id}/block`, { scope_entry_ids: [shown!.id] });
    expect(stale.statusCode).toBe(409);
    expect([...stale.json().error.metadata.scope_entry_ids].sort()).toEqual([...whole].sort());
    const removedOnce = await post("/api/v1/me/information-library/remove", { entry_ids: whole, confirm: true });
    expect(removedOnce.json().data).toEqual({ removed: 2 });

    // An archived Source keeps the copy but no longer names itself.
    const kept = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/keep", title: "Keep", text: "Kept body" });
    await collect(PERSONAL, follow, personalSource, kept);
    await db.pool.query(`UPDATE source_connections SET status='archived' WHERE id=$1`, [personalSource]);
    expect((await library()).entries[0]!.origins[0]!.source_name).toBeNull();
  });

  it("does not revive a removed Channel item when a rescan matches it again; a new collection of the address does", async () => {
    if (!db.available) return;
    const channel = randomUUID(), topic = randomUUID();
    await db.pool.query(`INSERT INTO source_channels (id,space_id,source_connection_id,created_by_user_id,name,channel_type,status,fetch_frequency,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'Conference feed','feed','active','daily',now(),now())`, [channel, PERSONAL, personalSource, OWNER]);
    await db.pool.query(`INSERT INTO source_goals (id,space_id,owner_user_id,agent_id,runtime_profile_id,intent_json,budget_json,status,legacy_channel_id,compatibility_json,updated_at)
      VALUES ($1,$2,$3,$4,$5,'{"intent":"feed","includes":[],"excludes":[]}'::jsonb,'{}'::jsonb,'running',$6,'{"scheduler_owner":"legacy"}'::jsonb,now())`, [topic, PERSONAL, OWNER, randomUUID(), randomUUID(), channel]);
    const link = async (itemId: string) => db.pool.query(`INSERT INTO source_channel_item_links (id,space_id,source_channel_id,source_item_id,status,matched_at,match_reason,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'active',clock_timestamp(),'canonical_uri',clock_timestamp(),clock_timestamp())
      ON CONFLICT (source_channel_id,source_item_id) DO UPDATE SET status='active',matched_at=EXCLUDED.matched_at,updated_at=EXCLUDED.updated_at`, [randomUUID(), PERSONAL, channel, itemId]);
    const scanned = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/feed-entry", title: "Feed entry", text: "Feed body" });
    // A scan that links an item whose body was already extracted retains it (no new extraction job needed).
    await link(scanned);
    await withQueryableTransaction(db.pool, tx => retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [scanned] }));
    const [entry] = (await library()).entries;
    expect(entry!.title).toBe("Feed entry");
    expect((await post("/api/v1/me/information-library/remove", { entry_ids: [entry!.id], confirm: true })).json().data).toEqual({ removed: 1 });
    // The next scan matches the same item again (matched_at moves): not a new collection, nothing revives.
    await link(scanned);
    await withQueryableTransaction(db.pool, tx => retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [scanned] }));
    expect((await library()).entries).toEqual([]);
    // A genuinely new collection (the Channel collects it under a new link after the removal) does, with the hint.
    await db.pool.query(`DELETE FROM source_channel_item_links WHERE source_channel_id=$1 AND source_item_id=$2`, [channel, scanned]);
    await capture(PERSONAL, scanned, "Feed body v2");
    await link(scanned);
    await withQueryableTransaction(db.pool, tx => retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [scanned] }));
    const [back] = (await library()).entries;
    expect(back).toMatchObject({ title: "Feed entry" });
    expect(back!.recollected_at).not.toBeNull();
  });

  it("retains team material only by an explicit act on team-public, Project-free items; export obeys copy-out and audits", async () => {
    if (!db.available) return;
    const teamFollow = await goal(TEAM, OWNER, TEAM_PROJECT);
    const shared = await item(TEAM, MEMBER, teamSource, { url: "https://paper.test/lab", title: "Lab call", text: "Lab text", visibility: "space_shared" });
    const privateOne = await item(TEAM, OWNER, teamSource, { url: "https://paper.test/private", title: "Private note", text: "Private text", visibility: "private" });
    const isolated = await item(TEAM, MEMBER, teamSource, { url: "https://paper.test/isolated", title: "Project only", text: "Project text", visibility: "space_shared", projectId: TEAM_PROJECT });
    await collect(TEAM, teamFollow, teamSource, shared);
    expect((await library()).entries).toHaveLength(0);

    expect((await post("/api/v1/me/information-library/keep", { space_id: TEAM, source_item_id: privateOne })).statusCode).toBe(422);
    // A Space-shared item restricted to a Project is Project-isolated material, never a team-public original.
    expect((await post("/api/v1/me/information-library/keep", { space_id: TEAM, source_item_id: isolated })).statusCode).toBe(422);
    await favoriteMaterial(db.pool, { spaceId: TEAM, userId: OWNER }, TEAM_PROJECT, isolated, true, { privateLinks: false }).catch(() => undefined);
    await favoriteMaterial(db.pool, { spaceId: TEAM, userId: OWNER }, TEAM_PROJECT, shared, true, { privateLinks: false });
    let list = await library();
    expect(list.entries.map(e => e.title)).toEqual(["Lab call"]);
    expect(list.entries[0]!).toMatchObject({ basis: "favorite", favorite: true });
    expect(list.entries[0]!.origins[0]).toMatchObject({ project_id: TEAM_PROJECT, project_name: "Lab project" });

    // The team does not allow copying out: the export withholds it and says so.
    let exported = await get("/api/v1/me/information-library/export");
    expect(exported.entries).toEqual([]);
    expect(exported.withheld_spaces).toEqual([{ space_id: TEAM, space_name: "Lab", entries: 1 }]);
    await db.pool.query(`UPDATE spaces SET member_copy_out_enabled=true WHERE id=$1`, [TEAM]);
    exported = await get("/api/v1/me/information-library/export");
    expect(exported.entries.map((e: { title: string }) => e.title)).toEqual(["Lab call"]);
    // B11: the exported original is recorded as a read of the member's Source item.
    expect((await db.pool.query(`SELECT resource_type,resource_id,owner_user_id,viewer_user_id FROM content_access_logs`)).rows)
      .toEqual([{ resource_type: "source_item", resource_id: shared, owner_user_id: MEMBER, viewer_user_id: OWNER }]);

    // Leaving the Project keeps it but hides the Project; leaving the Space hides the entry and its export (B4).
    await db.pool.query(`DELETE FROM project_members WHERE project_id=$1 AND user_id=$2`, [TEAM_PROJECT, OWNER]);
    list = await library();
    expect(list.entries).toHaveLength(1);
    expect(list.entries[0]!.origins.every(o => o.project_id === null && o.project_name === null)).toBe(true);
    // The Project view is refused once the Project is no longer read (and a Project without its Space is invalid).
    expect((await get(`/api/v1/me/information-library?space_id=${TEAM}&project_id=${TEAM_PROJECT}`, 404)).error).toBe("information_scope_unavailable");
    await get(`/api/v1/me/information-library?project_id=${TEAM_PROJECT}`, 422);
    await db.pool.query(`UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2`, [TEAM, OWNER]);
    expect((await library()).entries).toHaveLength(0);
    expect((await get("/api/v1/me/information-library/export")).entries).toHaveLength(0);
  });

  it("versions by real capture time: formatting-only changes, out-of-order captures, reverts, history search and cursors", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const cfp = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/cfp", title: "CFP" });
    await capture(PERSONAL, cfp, DEADLINE_V1, { at: "2026-12-02T00:00:00Z" });
    await collect(PERSONAL, follow, personalSource, cfp);
    await capture(PERSONAL, cfp, DEADLINE_V1.replace(/\n/g, "  \n "), { at: "2026-12-03T00:00:00Z" });
    await collect(PERSONAL, follow, personalSource, cfp);
    expect((await library()).entries[0]!.version_count).toBe(1);
    await capture(PERSONAL, cfp, DEADLINE_V2, { at: "2026-12-04T00:00:00Z" });
    await collect(PERSONAL, follow, personalSource, cfp);
    const [entry] = (await library()).entries;
    let detail = await get(`/api/v1/me/information-library/entries/${entry!.id}`);
    expect(detail.versions.map((v: { captured_at: string; current: boolean }) => [v.captured_at.slice(0, 10), v.current])).toEqual([["2026-12-02", false], ["2026-12-04", true]]);
    const older = detail.versions[0].id;
    const compared = await get(`/api/v1/me/information-library/entries/${entry!.id}?compare=${older}`);
    expect(compared.compare.lines.filter((l: { kind: string }) => l.kind !== "same")).toEqual([
      { kind: "removed", text: "Deadline: 1 March 2027." }, { kind: "added", text: "Deadline: 15 March 2027." }]);
    // The old deadline is still found in history.
    expect((await library("?q=" + encodeURIComponent("1 March"))).entries.map(e => e.id)).toEqual([entry!.id]);

    // A late, older capture of the old text changes nothing; a newer capture reverting to it makes it current again.
    await capture(PERSONAL, cfp, DEADLINE_V1, { at: "2026-12-01T00:00:00Z" });
    await collect(PERSONAL, follow, personalSource, cfp);
    detail = await get(`/api/v1/me/information-library/entries/${entry!.id}`);
    expect(detail.text).toBe(DEADLINE_V2);
    expect(detail.versions.map((v: { captured_at: string }) => v.captured_at.slice(0, 10))).toEqual(["2026-12-02", "2026-12-04"]);
    await capture(PERSONAL, cfp, DEADLINE_V1, { at: "2026-12-05T00:00:00Z" });
    await collect(PERSONAL, follow, personalSource, cfp);
    detail = await get(`/api/v1/me/information-library/entries/${entry!.id}`);
    expect(detail.text).toBe(DEADLINE_V1);
    expect(detail.versions).toHaveLength(2);

    for (const bad of ["x", Buffer.from(JSON.stringify(["not a time", "id"])).toString("base64url"), Buffer.from(JSON.stringify(["2026-01-01 00:00:00+00", "'; drop"])).toString("base64url"),
      Buffer.from(JSON.stringify(["2026-12-20 09:30:00+99:99", randomUUID()])).toString("base64url"),
      Buffer.from(JSON.stringify(["2026-02-30 09:30:00+00", randomUUID()])).toString("base64url")]) {
      expect((await get(`/api/v1/me/information-library?cursor=${bad}`, 422)).code).toBe("information_library_cursor_invalid");
    }
    // Paging continues past the first page.
    await collect(PERSONAL, follow, personalSource, await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/two", title: "Two", text: "Two" }));
    const first = await library("?limit=1");
    expect(first.next_cursor).not.toBeNull();
    const second = await library(`?limit=1&cursor=${first.next_cursor}`);
    expect(second.entries.map(e => e.id)).not.toEqual(first.entries.map(e => e.id));
    expect(diffLines("a".repeat(300_000), "b".repeat(200_000))).toBeNull();
  });

  it("acts on a merged same-text result whole, with one reading state, star and set of origins in list and detail", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const cfp = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/cfp", title: "CFP", text: DEADLINE_V2 });
    const mirror = await item(PERSONAL, OWNER, personalSource, { url: "https://mirror.test/cfp", title: "CFP mirror", text: DEADLINE_V2 });
    const similar = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/cfp-workshop", title: "Workshop", text: DEADLINE_V2 + "\nWorkshop track." });
    for (const id of [cfp, mirror, similar]) await collect(PERSONAL, follow, personalSource, id);
    await db.pool.query(`INSERT INTO source_item_user_states (id,space_id,source_item_id,user_id,read_status,favorite,created_at,updated_at) VALUES ($1,$2,$3,$4,'read',true,now(),now())`, [randomUUID(), PERSONAL, mirror, OWNER]);
    const list = await library();
    expect(list.entries).toHaveLength(2);
    const merged = list.entries.find(e => e.same_text_entry_ids.length)!;
    expect(merged).toMatchObject({ read_status: "read", favorite: true });
    expect(merged.origins.map(o => o.source_item_id).sort()).toEqual([cfp, mirror].sort());
    const detail = await get(`/api/v1/me/information-library/entries/${merged.same_text_entry_ids[0]}`);
    expect(detail.entry).toMatchObject({ read_status: "read", favorite: true });
    expect(detail.entry.origins.map((o: { source_item_id: string }) => o.source_item_id).sort()).toEqual([cfp, mirror].sort());
    expect(await count("information_library_bodies")).toBe(2);

    const whole = [merged.id, ...merged.same_text_entry_ids];
    let response = await post("/api/v1/me/information-library/remove", { entry_ids: [merged.id], confirm: true });
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain("information_library_scope_changed");
    response = await post(`/api/v1/me/information-library/entries/${merged.id}/block`, { scope_entry_ids: [merged.id] });
    expect(response.statusCode).toBe(409);
    response = await post("/api/v1/me/information-library/remove", { entry_ids: whole, confirm: true });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data).toEqual({ removed: 2 });
    // Removing again counts nothing.
    expect((await post("/api/v1/me/information-library/remove", { entry_ids: whole, confirm: true })).json().data).toEqual({ removed: 0 });
    expect((await library()).entries.map(e => e.title)).toEqual(["Workshop"]);
  });

  it("removes and blocks only the owner's copy; repeats, re-extraction and paused follows do not restore it, a new follow does", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const a = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/a", title: "A", text: "Alpha ".repeat(2000) });
    const b = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/b", title: "B", text: "Beta" });
    await collect(PERSONAL, follow, personalSource, a);
    await collect(PERSONAL, follow, personalSource, b);
    const list = await library();
    expect(list.usage.stored_bytes).toBeLessThan(list.usage.text_bytes);
    const [ea, eb] = ["A", "B"].map(t => list.entries.find(e => e.title === t)!.id);

    expect((await post("/api/v1/me/information-library/remove", { entry_ids: [ea] })).statusCode).toBe(422);
    expect((await post("/api/v1/me/information-library/remove", { entry_ids: [ea], confirm: true })).json().data).toEqual({ removed: 1 });
    expect((await library()).entries.map(e => e.title)).toEqual(["B"]);
    // The same follow finding it again, and a re-extraction of a new text, are not a new collection.
    await collect(PERSONAL, follow, personalSource, a);
    await capture(PERSONAL, a, "Alpha changed");
    await collect(PERSONAL, follow, personalSource, a);
    // A paused follow newly holding it is not either.
    await collect(PERSONAL, await goal(PERSONAL, OWNER, null, "paused"), personalSource, a);
    expect((await library()).entries.map(e => e.title)).toEqual(["B"]);
    // A running follow that newly holds it after the removal is.
    await collect(PERSONAL, await goal(PERSONAL, OWNER), personalSource, a);
    const back = (await library()).entries.find(e => e.title === "A")!;
    expect(back.recollected_at).not.toBeNull();

    expect((await post(`/api/v1/me/information-library/entries/${eb}/block`, { scope_entry_ids: [eb] })).json().data).toMatchObject({ status: "blocked", blocked: 1 });
    await collect(PERSONAL, await goal(PERSONAL, OWNER), personalSource, b);
    expect((await library()).entries.map(e => e.title)).toEqual(["A"]);
    expect((await library("?status=blocked")).entries.map(e => e.title)).toEqual(["B"]);
    expect((await post("/api/v1/me/information-library/keep", { space_id: PERSONAL, source_item_id: b })).statusCode).toBe(409);
    expect((await post(`/api/v1/me/information-library/entries/${eb}/unblock`)).statusCode).toBe(200);
    expect((await library("?status=blocked")).entries).toHaveLength(0);
    as(MEMBER, TEAM);
    expect((await post("/api/v1/me/information-library/remove", { entry_ids: [back.id], confirm: true })).statusCode).toBe(404);
  });

  it("previews backfill read-only with exact counts, applies it repeatably, and revives nothing", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const old = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/old", title: "Old", text: "Old text" });
    const removed = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/removed", title: "Removed", text: "Gone" });
    for (const id of [old, removed]) await associate(PERSONAL, follow, personalSource, id);
    await db.pool.query(`INSERT INTO information_library_entries (id,space_id,owner_user_id,identity_key,title,status,retention_basis,removed_at) VALUES ($1,$2,$3,'https://paper.test/removed','','removed','follow',now())`, [randomUUID(), PERSONAL, OWNER]);
    // A removed original nobody would collect again is not counted as skipped.
    await db.pool.query(`INSERT INTO information_library_entries (id,space_id,owner_user_id,identity_key,title,status,retention_basis,removed_at) VALUES ($1,$2,$3,'https://paper.test/unrelated','','removed','follow',now())`, [randomUUID(), PERSONAL, OWNER]);

    const preview = await get("/api/v1/me/information-library/backfill");
    expect(preview.complete).toBe(true);
    expect(preview.spaces.find((s: { space_id: string }) => s.space_id === PERSONAL)).toMatchObject({ new_entries: 1, new_versions: 1, skipped_removed_or_blocked: 1 });
    expect(await count("information_library_versions")).toBe(0);
    expect(await count("information_library_entries")).toBe(2);
    expect((await library()).entries).toHaveLength(0);
    const applied = await post("/api/v1/me/information-library/backfill");
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().data).toEqual({ new_entries: 1, new_versions: 1, complete: true, next_cursor: null });
    expect((await post("/api/v1/me/information-library/backfill")).json().data).toEqual({ new_entries: 0, new_versions: 0, complete: true, next_cursor: null });
    expect((await get("/api/v1/me/information-library/backfill")).spaces.find((s: { space_id: string }) => s.space_id === PERSONAL)).toMatchObject({ new_entries: 0, new_versions: 0 });
    const list = await library();
    expect(list.entries.map(e => e.title)).toEqual(["Old"]);
    expect(list.entries[0]!.recollected_at).toBeNull();
    expect(await count("activity_records")).toBe(0);
    const exported = await get("/api/v1/me/information-library/export");
    expect(exported.entries[0].versions[0].text).toBe("Old text");
  });

  it("exports from one snapshot: an original retained while the export runs is neither counted nor paged in", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const first = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/first", title: "First", text: "First text" });
    await collect(PERSONAL, follow, personalSource, first);
    const late = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/late", title: "Late", text: "Late text" });
    const { exportLibrary } = await import("../src/modules/informationCenter/library/read.js");
    // Right after the export counted the library, another collection retains a new original on another connection.
    let injected = false;
    const pool = { connect: async () => {
      const client = await db.pool.connect();
      return new Proxy(client, { get(target, key) {
        if (key === "query") return async (...args: Parameters<typeof client.query>) => {
          const result = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args);
          if (!injected && typeof args[0] === "string" && args[0].includes("GROUP BY e.space_id")) { injected = true; await collect(PERSONAL, follow, personalSource, late); }
          return result;
        };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    } };
    const exported = await exportLibrary(pool as never, OWNER) as { entries: Array<{ title: string }> };
    expect(injected).toBe(true);
    expect(exported.entries.map(e => e.title)).toEqual(["First"]);
    expect((await get("/api/v1/me/information-library/export")).entries.map((e: { title: string }) => e.title).sort()).toEqual(["First", "Late"]);
  });

  it("previews why earlier material cannot be added: a capture without public evidence is counted, an empty body is not, nothing is fetched", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const legacy = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/legacy", title: "Legacy" });
    await capture(PERSONAL, legacy, "Collected before capture evidence", { evidence: false });
    const blank = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/blank", title: "Blank" });
    await capture(PERSONAL, blank, "   \n  ");
    const good = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/good", title: "Good", text: "Public text" });
    for (const id of [legacy, blank, good]) await associate(PERSONAL, follow, personalSource, id);
    const jobs = await count("extraction_jobs");

    const preview = await get("/api/v1/me/information-library/backfill");
    expect(preview.spaces.find((s: { space_id: string }) => s.space_id === PERSONAL)).toMatchObject({ new_entries: 1, new_versions: 1, skipped_unproven: 1 });
    // The preview proves nothing by fetching again and writes nothing.
    expect(await count("extraction_jobs")).toBe(jobs);
    expect(await count("information_library_entries")).toBe(0);
    expect((await post("/api/v1/me/information-library/backfill")).json().data).toMatchObject({ new_entries: 1 });
    expect((await library()).entries.map(e => e.title)).toEqual(["Good"]);
    // The unproven original stays out and is still explained; it is never inferred public from its address.
    expect((await get("/api/v1/me/information-library/backfill")).spaces.find((s: { space_id: string }) => s.space_id === PERSONAL)).toMatchObject({ new_entries: 0, skipped_unproven: 1 });
    expect(await count("extraction_jobs")).toBe(jobs);
  });

  it("backfills through a long run of unprovable candidates with a real cursor: every window moves on and preview matches it", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    // Candidates sort by item id; make the first ones unprovable (no fetched address / no body / Agent text only) and
    // the last ones good, so a bound counted in candidates read would repeat the same unprovable window forever.
    const ids = Array.from({ length: 9 }, (_, n) => `1d0000aa-0000-4000-8000-${String(n).padStart(12, "0")}`);
    for (const [n, id] of ids.entries()) {
      await db.pool.query(
        `INSERT INTO source_items (id,space_id,owner_user_id,visibility,access_level,connection_id,item_type,title,source_uri,canonical_uri,source_domain,first_seen_at,last_seen_at,content_state,retention_policy,metadata_json,created_at,updated_at)
         VALUES ($1,$2,$3,'private','full',$4,'feed_entry',$5,$6,$6,'paper.test',now(),now(),'content_saved','full_text','{}'::jsonb,now(),now())`,
        [id, PERSONAL, OWNER, personalSource, `Item ${n}`, `https://paper.test/bulk/${n}`]);
      if (n < 3) await capture(PERSONAL, id, `Unproven ${n}`, { fetchedUrl: null });
      else if (n < 5) await capture(PERSONAL, id, `Agent ${n}`, { method: "agent_provided_v1" });
      else if (n === 5) { /* no body at all */ }
      else await capture(PERSONAL, id, `Good ${n}`);
      await associate(PERSONAL, follow, personalSource, id);
    }
    const bounds = { page: 2, maxProven: 1, maxScanned: 3 };
    const seen: (string | null)[] = [];
    let cursor: string | null = null, kept = 0;
    for (let run = 0; run < 10; run++) {
      const preview = await previewBackfillCounts(db.pool, OWNER, cursor, bounds);
      const applied = await withQueryableTransaction(db.pool, tx => backfillPerson(tx, OWNER, cursor, bounds));
      expect(applied.nextCursor).toBe(preview.nextCursor);
      expect(applied.newEntries).toBe(preview.counts.get(PERSONAL)?.new_entries ?? 0);
      kept += applied.newEntries;
      expect(seen).not.toContain(applied.nextCursor ?? "end");
      seen.push(applied.nextCursor ?? "end");
      cursor = applied.nextCursor;
      if (applied.complete) break;
    }
    expect(seen.at(-1)).toBe("end");
    expect(kept).toBe(3);
    expect((await library()).entries.map(e => e.title).sort()).toEqual(["Item 6", "Item 7", "Item 8"]);
    // A newer Agent or untrusted capture does not keep a retained item pending: a new sweep finds nothing left.
    await capture(PERSONAL, ids[6]!, "Agent rewrite", { method: "agent_provided_v1" });
    await capture(PERSONAL, ids[7]!, "Untrusted rewrite", { trust: "untrusted" });
    const again = await withQueryableTransaction(db.pool, tx => backfillPerson(tx, OWNER, null, { page: 50, maxProven: 50, maxScanned: 50 }));
    expect(again).toMatchObject({ newEntries: 0, newVersions: 0, complete: true, nextCursor: null });
    // The HTTP cursor is validated and passed through.
    expect((await get("/api/v1/me/information-library/backfill?cursor=bad", 400)).code).toBe("information_library_cursor_invalid");
    const nulCursor = Buffer.from(JSON.stringify(["a\u0000", "b", "c"])).toString("base64url");
    expect((await get(`/api/v1/me/information-library/backfill?cursor=${nulCursor}`, 400)).code).toBe("information_library_cursor_invalid");
    const forged = Buffer.from(JSON.stringify([PERSONAL, ids[8], follow])).toString("base64url");
    expect((await get(`/api/v1/me/information-library/backfill?cursor=${forged}`)).next_cursor).toBeNull();
    expect((await post("/api/v1/me/information-library/backfill", { cursor: "bad" })).statusCode).toBe(422);
  });

  it("runs intake as one real transaction on a bare client, under a savepoint inside an outer one, and never fails the caller", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const one = await item(PERSONAL, OWNER, personalSource, { url: "https://paper.test/one", title: "One", text: "One" });
    await associate(PERSONAL, follow, personalSource, one);
    const client = await db.pool.connect();
    try {
      // A bare checked-out client: a failure after the first writes leaves nothing behind.
      await retainSafely(client, async tx => { await retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [one] }); throw new Error("boom"); });
      expect(await count("information_library_entries")).toBe(0);
      await retainSafely(client, tx => retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [one] }));
      expect(await count("information_library_entries")).toBe(1);
      // Inside the caller's transaction: a failing intake rolls back to its savepoint and the caller still commits.
      await client.query("BEGIN");
      await client.query(`UPDATE source_items SET title='Renamed' WHERE id=$1`, [one]);
      await retainSafely(client, async () => { await client.query("SELECT 1/0"); });
      await client.query("COMMIT");
      expect((await db.pool.query(`SELECT title FROM source_items WHERE id=$1`, [one])).rows[0].title).toBe("Renamed");
    } finally {
      client.release();
    }
  });

  it("serializes body reuse with removal so concurrent intake and cleanup neither fail nor deadlock", async () => {
    if (!db.available) return;
    const follow = await goal(PERSONAL, OWNER);
    const items: string[] = [];
    for (let n = 0; n < 6; n++) items.push(await item(PERSONAL, OWNER, personalSource, { url: `https://paper.test/same-${n}`, title: `Same ${n}`, text: "Shared body" }));
    await collect(PERSONAL, follow, personalSource, items[0]!);
    const first = (await library()).entries[0]!.id;
    for (const id of items.slice(1)) await associate(PERSONAL, follow, personalSource, id);
    const results = await Promise.allSettled([
      withQueryableTransaction(db.pool, tx => removeEntries(tx, OWNER, [first], "removed")),
      ...items.slice(1).map(id => withQueryableTransaction(db.pool, tx => retainCollectedItems(tx, { spaceId: PERSONAL, itemIds: [id] }))),
    ]);
    expect(results.filter(r => r.status === "rejected")).toEqual([]);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM information_library_versions v LEFT JOIN information_library_bodies b ON b.id=v.body_id WHERE b.id IS NULL`)).rows[0].n).toBe(0);
    expect(await count("information_library_bodies")).toBe(1);
  });
});
