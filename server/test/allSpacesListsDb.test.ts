import { randomUUID } from "node:crypto";
import { deflateRawSync } from "node:zlib";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALL_SPACES_LISTS, AllSpacesListPageSchema, AllSpacesReadingPageSchema, AllSpacesReadingQuerySchema, type ReadingStateRequest } from "@rainver/protocol";
import { loadConfig } from "../src/config.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { AllSpacesLists } from "../src/modules/frontendSupport/allSpacesLists.js";
import { frontendSupportModule } from "../src/modules/frontendSupport/index.js";
import { ReadingPreferences } from "../src/modules/informationDigest/readingPreferences.js";
import { ReadingService } from "../src/modules/informationDigest/readingService.js";
import { HttpError } from "../src/modules/routeUtils/common.js";
import { SourceItemUserStateStore } from "../src/modules/sources/readingState.js";
import { PgTaskRepository } from "../src/modules/tasks/repository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { resetTables } from "./support/resetTables.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
// Two Spaces the person belongs to share one name; a third is not theirs.
const first = randomUUID(), second = randomUUID(), foreign = randomUUID();
const me = randomUUID(), other = randomUUID();
let app: FastifyInstance;

const minute = (n: number) => new Date(Date.UTC(2026, 0, 1, 12, n)).toISOString();

async function membership(space: string, user: string, role = "member") {
  await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'active',now(),now())`, [randomUUID(), space, user, role]);
}
async function task(space: string, title: string, at: string, owner = me, visibility = "private") {
  const id = randomUUID();
  await new PgTaskRepository(db.pool).createTask({ spaceId: space, userId: owner }, { title, visibility });
  await db.pool.query("UPDATE tasks SET id=$1, updated_at=$2 WHERE space_id=$3 AND title=$4", [id, at, space, title]);
  return id;
}
async function proposal(space: string, title: string, urgency: string, at: string, owner = me) {
  const id = randomUUID();
  await db.pool.query(`INSERT INTO proposals(id,space_id,proposal_type,status,risk_level,preview,urgency,title,payload_json,visibility,created_by_user_id,owner_user_id,created_at,updated_at)
    VALUES($1,$2,'memory_create','pending','low',false,$3,$4,'{}','private',$5,$5,$6,$6)`, [id, space, urgency, title, owner, at]);
  return id;
}
async function reading(space: string, title: string, at: string) {
  const id = randomUUID(), digest = randomUUID();
  await db.pool.query(`INSERT INTO source_items(id,space_id,owner_user_id,created_by_user_id,visibility,item_type,title,canonical_uri,source_uri,content_hash,content_state,retention_policy,first_seen_at,last_seen_at,created_at,updated_at)
    VALUES($1,$2,$3,$3,'private','external_url',$4,$5,$5,'hash','metadata_only','metadata_only',$6,$6,$6,$6)`, [id, space, me, title, `https://example.test/${id}`, at]);
  const day = `2025-${String(1 + (digestDay % 12)).padStart(2, "0")}-${String(1 + (digestDay++ % 28)).padStart(2, "0")}`;
  await db.pool.query(`INSERT INTO information_digests(id,space_id,digest_type,owner_user_id,digest_date,period_start_utc,period_end_utc,generated_at,created_at,updated_at)
    VALUES($1,$2,'personal',$3,$4,$5::timestamptz - interval '1 day',$5,$5,$5,$5)`, [digest, space, me, day, at]);
  await db.pool.query(`INSERT INTO information_digest_items(id,space_id,digest_id,source_item_id,section,position,quota_slot,score,rationale,created_at) VALUES($1,$2,$3,$4,'interest',0,'interest',1,'r',$5)`, [randomUUID(), space, digest, id, at]);
}
let digestDay = 0;

beforeEach(async () => {
  if (!db.available) return;
  await resetTables(db.pool, ["spaces", "users", "source_connectors", "source_providers"], { cascade: true });
  await db.pool.query(`INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Lab','team',now(),now()),($2,'Lab','team',now(),now()),($3,'Elsewhere','team',now(),now())`, [first, second, foreign]);
  for (const user of [me, other]) await db.pool.query(`INSERT INTO users(id,display_name,status,email,registration_source,created_at,updated_at) VALUES($1,'P','active',$2,'system',now(),now())`, [user, `${user}@test.invalid`]);
  await membership(first, me); await membership(second, me); await membership(foreign, other, "owner"); await membership(first, other, "owner");
  // The browsed Space is one the person has no part in: it must change nothing.
  __setAuthIdentityForTests({ spaceId: foreign, userId: me });
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [frontendSupportModule]);
});
afterEach(async () => { vi.restoreAllMocks(); __setAuthIdentityForTests(null); await app?.close(); });

const get = async (url: string) => {
  const response = await app.inject({ method: "GET", url: `/api/v1/me/${url}`, headers: { "x-rainver-space-id": foreign } });
  return { status: response.statusCode, body: response.json() };
};
const page = async (url: string) => {
  const { status, body } = await get(url);
  expect(status, JSON.stringify(body)).toBe(200);
  return AllSpacesListPageSchema.parse(body);
};
const titles = (body: { items: unknown[] }) => body.items.map(item => (item as { title?: string; proposed_title?: string }).title ?? (item as { proposed_title?: string }).proposed_title);

describe("a person's lists over every Space", () => {
  it("answers every list, and refuses an unknown one", async () => {
    for (const list of ALL_SPACES_LISTS) {
      const body = await page(`lists/${list}`);
      expect(body.spaces.map(space => space.space_id).sort(), list).toEqual([first, second].sort());
    }
    expect((await get("lists/members")).status).toBe(404);
    expect((await get("lists/tasks?limit=0")).status).toBe(422);
    expect((await get("lists/proposals?status=nonsense")).status).toBe(422);
  });

  it("merges in the list's own order, pages without a gap or repeat, and counts only what the person reads", async () => {
    const expected: string[] = [];
    for (let i = 0; i < 9; i++) {
      await task(i % 3 ? first : second, `T${i}`, minute(i));
      expected.unshift(`T${i}`);
    }
    await task(first, "A colleague's private Task", minute(30), other);
    await task(foreign, "Another Space's Task", minute(31), other, "space_shared");
    const seen: unknown[] = [];
    for (let offset = 0; offset < 12; offset += 2) {
      const body = await page(`lists/tasks?limit=2&offset=${offset}`);
      expect(body.total).toBe(9);
      expect(body.has_more).toBe(offset + 2 < 9);
      seen.push(...titles(body));
    }
    expect(seen).toEqual(expected);
    const all = await page("lists/tasks");
    expect(Object.fromEntries(all.spaces.map(space => [space.space_id, space.total]))).toEqual({ [first]: 6, [second]: 3 });
    expect(all.items.find(item => (item as { title?: string }).title === "T0")!.space_id).toBe(second);
    expect(titles(await page("lists/tasks?q=T4"))).toEqual(["T4"]);
  });

  it("reads past one chunk of a Space", async () => {
    await db.pool.query(`INSERT INTO activity_records(id,space_id,user_id,owner_user_id,visibility,activity_type,title,content,payload_json,status,occurred_at,created_at,updated_at)
      SELECT gen_random_uuid()::text, CASE WHEN n%50=0 THEN $1 ELSE $2 END, $3,$3,'private','note','A'||n,'x','{}','raw',
        '2026-01-01T00:00:00Z'::timestamptz + n*interval '1 minute', now(), now() FROM generate_series(1,450) n`, [first, second, me]);
    const seen: unknown[] = [];
    for (let offset = 0; ; offset += 200) {
      const body = await page(`lists/activity?status=raw&limit=200&offset=${offset}`);
      expect(body.total).toBeNull();
      seen.push(...titles(body));
      if (!body.has_more) break;
    }
    expect(seen).toEqual(Array.from({ length: 450 }, (_, i) => `A${450 - i}`));
  });

  it("orders reviews by urgency across Spaces and answers the exact pending total", async () => {
    await proposal(first, "low", "low", minute(9)); await proposal(second, "critical", "critical", minute(1));
    await proposal(first, "high", "high", minute(2)); await proposal(second, "normal", "normal", minute(3));
    await proposal(foreign, "not mine", "critical", minute(9), other);
    expect(titles(await page("lists/proposals"))).toEqual(["critical", "high", "normal", "low"]);
    expect(await page("lists/proposals?limit=1")).toMatchObject({ total: 4, has_more: true });
    expect(titles(await page("lists/proposals?urgency=high"))).toEqual(["high"]);
  });

  it("pages tied Memory without a gap or repeat, and orders domains by name across Spaces", async () => {
    await db.pool.query(`INSERT INTO memory_entries(id,space_id,owner_user_id,subject_user_id,scope_type,memory_layer,memory_type,status,visibility,access_level,sensitivity_level,namespace,title,content,confidence,importance,version,access_count,created_by,created_at,updated_at)
      SELECT gen_random_uuid()::text, CASE WHEN n%3=0 THEN $1 ELSE $2 END,$3,$3,'user','semantic','preference','active','private','full','normal','user.default','M'||n,'x',1,0.5,1,0,$3,'2026-01-01T00:00:00Z','2026-01-01T00:00:00Z' FROM generate_series(1,260) n`, [first, second, me]);
    const seen: unknown[] = [];
    for (let offset = 0; offset < 260; offset += 50) {
      const body = await page(`lists/memory?limit=50&offset=${offset}`);
      expect(body.total).toBe(260);
      seen.push(...titles(body));
      // A row rewritten in place moves in the table, not in the list.
      await db.pool.query("UPDATE memory_entries SET confidence=confidence WHERE title=$1", [`M${offset + 1}`]);
    }
    expect(new Set(seen).size).toBe(260);
    expect(seen).toHaveLength(260);
    for (const [space, name] of [[first, "apple"], [first, "Zoology"], [second, "Banana"], [second, "cherry"]]) {
      await db.pool.query("INSERT INTO focus_areas(id,space_id,owner_user_id,name,created_at,updated_at) VALUES($1,$2,$3,$4,now(),now())", [randomUUID(), space, me, name]);
    }
    expect((await page("lists/focus_areas?limit=3")).items.map(item => (item as { name?: string }).name)).toEqual(["apple", "Banana", "cherry"]);
    expect(await page("lists/focus_areas?limit=3&offset=3")).toMatchObject({ total: 4, has_more: false, items: [{ name: "Zoology" }] });
  });

  it("lists the Boards of every Space as each lists its own, in its order, and none the person cannot read", async () => {
    const board = async (space: string, name: string, at: string, sort: number | null = null, owner = me) => {
      const { id } = await new PgTaskRepository(db.pool).createBoard({ spaceId: space, userId: owner }, { name }) as { id: string };
      await db.pool.query("UPDATE boards SET sort_order=$2, updated_at=$3 WHERE id=$1", [id, sort, at]);
      return id;
    };
    const pinned = await board(second, "Pinned", minute(1), 1);
    const newest = await board(first, "Newest", minute(9));
    const older = await board(second, "Older", minute(4));
    await board(foreign, "Another Space's", minute(20), null, other);
    const all = await page("lists/boards");
    expect(all.items.map(item => [(item as { id?: string }).id, item.space_id])).toEqual([[pinned, second], [newest, first], [older, second]]);
    for (const space of [first, second]) {
      const own = await new PgTaskRepository(db.pool).listBoards({ spaceId: space, userId: me }, { projectFolderId: null, projectId: null, status: null, limit: 50, offset: 0 });
      expect(all.items.filter(item => item.space_id === space).map(item => (item as { id?: string }).id)).toEqual(own.items.map((item: { id?: unknown }) => item.id));
    }
    const paged = [await page("lists/boards?limit=2"), await page("lists/boards?limit=2&offset=2")];
    expect(paged.map(part => part.has_more)).toEqual([true, false]);
    expect(paged.flatMap(part => part.items)).toEqual(all.items);
  });

  it("applies an object filter only in the Space that owns the object", async () => {
    const project = randomUUID();
    await db.pool.query(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'P','active',now(),now())`, [project, second, me]);
    const inside = await proposal(second, "in project", "normal", minute(1));
    await db.pool.query("UPDATE proposals SET project_id=$1 WHERE id=$2", [project, inside]);
    await proposal(first, "elsewhere", "normal", minute(2));
    const body = await page(`lists/proposals?project_id=${project}`);
    expect(titles(body)).toEqual(["in project"]);
    expect(body.spaces.map(space => space.space_id)).toEqual([second]);
    // A Project of a Space they are not in is answered exactly as one that does not exist.
    const hidden = randomUUID();
    await db.pool.query(`INSERT INTO projects(id,space_id,owner_user_id,name,status,created_at,updated_at) VALUES($1,$2,$3,'P','active',now(),now())`, [hidden, foreign, other]);
    const unknown = await get(`lists/proposals?project_id=${randomUUID()}`);
    expect(unknown).toMatchObject({ status: 422, body: { detail: "Project not found" } });
    expect(await get(`lists/proposals?project_id=${hidden}`)).toEqual(unknown);
  });

  it("keeps the other Spaces' rows when one cannot be read, and says which", async () => {
    await task(first, "one", minute(1)); await task(second, "two", minute(2));
    const list = PgTaskRepository.prototype.listTasks;
    vi.spyOn(PgTaskRepository.prototype, "listTasks").mockImplementation(function (this: PgTaskRepository, identity, filters) {
      return identity.spaceId === second ? Promise.reject(new Error("connection lost")) : list.call(this, identity, filters);
    });
    const body = await page("lists/tasks");
    expect(titles(body)).toEqual(["one"]);
    expect(body.spaces).toContainEqual({ space_id: second, status: "failed", total: null });
    expect(body.total).toBe(1);
    expect(JSON.stringify(body)).not.toContain("connection lost");
  });

  it("shows none of a Space that fails part way through its rows", async () => {
    for (let i = 0; i < 210; i++) await db.pool.query(`INSERT INTO tasks SELECT * FROM jsonb_populate_record(NULL::tasks, (SELECT to_jsonb(t) FROM tasks t WHERE t.id=$1) || jsonb_build_object('id',$2::text,'title',$3::text))`,
      [i ? seeded : (seeded = await task(second, "seed", minute(1))), randomUUID(), `S${i}`]);
    await task(first, "kept", minute(0));
    const list = PgTaskRepository.prototype.listTasks;
    vi.spyOn(PgTaskRepository.prototype, "listTasks").mockImplementation(function (this: PgTaskRepository, identity, filters) {
      return identity.spaceId === second && filters.offset > 0 ? Promise.reject(new Error("lost")) : list.call(this, identity, filters);
    });
    const body = await new AllSpacesLists(db.pool, loadConfig({ SERVER_DATABASE_URL: db.connectionUri })).list(me, "tasks", { limit: "100", offset: "150" });
    expect(body.items).toEqual([]);
    expect(body.total).toBe(1);
    expect(body.spaces).toContainEqual({ space_id: second, status: "failed", total: null });
  });

  it("drops a Space whose membership ends, before or while it is read", async () => {
    await task(first, "stays", minute(1)); await task(second, "goes", minute(2));
    const list = PgTaskRepository.prototype.listTasks;
    vi.spyOn(PgTaskRepository.prototype, "listTasks").mockImplementation(async function (this: PgTaskRepository, identity, filters) {
      const read = await list.call(this, identity, filters);
      if (identity.spaceId === second) await db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2", [second, me]);
      return read;
    });
    const during = await page("lists/tasks");
    expect(titles(during)).toEqual(["stays"]);
    expect(during.spaces.map(space => space.space_id)).toEqual([first]);
    expect(await page("lists/tasks")).toMatchObject({ total: 1 });
    await db.pool.query("UPDATE space_memberships SET status='removed' WHERE user_id=$1", [me]);
    expect(await page("lists/tasks")).toMatchObject({ items: [], total: 0, spaces: [], has_more: false });
  });
});

let seeded = "";

describe("a person's reading over every Space", () => {
  it("continues each Space from its own place to the end", async () => {
    const expected: string[] = [];
    for (let i = 0; i < 7; i++) {
      await reading(i < 5 && i % 2 ? first : second, `R${i}`, minute(i));
      expected.unshift(`R${i}`);
    }
    for (const [sort, order] of [["newest", expected], ["oldest", [...expected].reverse()]] as const) {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const { status, body } = await get(`reading?limit=2&sort=${sort}${cursor ? `&cursor=${cursor}` : ""}`);
        expect(status, JSON.stringify(body)).toBe(200);
        const parsed = AllSpacesReadingPageSchema.parse(body);
        expect(parsed.total, JSON.stringify([sort, seen, parsed.spaces])).toBe(7);
        seen.push(...parsed.items.map(item => item.title));
        cursor = parsed.next_cursor;
      } while (cursor && seen.length < 20);
      expect(seen).toEqual(order);
    }
    expect((await get("reading?cursor=nonsense")).status).toBe(422);
    expect((await get("reading?topic=x")).status).toBe(422);
  });

  const leave = (space: string) => db.pool.query("UPDATE space_memberships SET status='removed' WHERE space_id=$1 AND user_id=$2", [space, me]);
  it("starts again once a Space the list began with is no longer read, also one with no more rows", async () => {
    // First: read to its end on the first page. Second: more to come.
    await reading(first, "gone", minute(9));
    for (let i = 0; i < 4; i++) await reading(second, `R${i}`, minute(i));
    const page = async (query = "") => get(`reading?limit=2${query}`);
    const { body } = await page();
    expect(titles(body)).toEqual(["gone", "R3"]);
    await leave(first);
    expect(await page(`&cursor=${body.next_cursor}`)).toMatchObject({ status: 409 });
    const again = AllSpacesReadingPageSchema.parse((await page()).body);
    expect([titles(again), again.total, again.spaces.map(space => space.space_id)]).toEqual([["R3", "R2"], 4, [second]]);
    expect((await page(`&cursor=${again.next_cursor}`)).status).toBe(200);
  });

  /** One recommendation of a Project of the first Space, which the person reads there and chose to see in their own Reading. */
  async function projectReading(title: string, at: string) {
    const project = randomUUID(), id = randomUUID(), digest = randomUUID();
    await db.pool.query(`INSERT INTO projects(id,space_id,name,status,owner_user_id,created_at,updated_at) VALUES($1,$2,'Study','active',$3,now(),now())`, [project, first, other]);
    await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), first, project, me]);
    await db.pool.query(`INSERT INTO source_items(id,space_id,project_id,owner_user_id,created_by_user_id,visibility,item_type,title,canonical_uri,source_uri,content_hash,content_state,retention_policy,first_seen_at,last_seen_at,created_at,updated_at)
      VALUES($1,$2,$3,$4,$4,'space_shared','external_url',$5,$6,$6,'hash','metadata_only','metadata_only',$7,$7,$7,$7)`, [id, first, project, other, title, `https://example.test/${id}`, at]);
    await db.pool.query(`INSERT INTO information_digests(id,space_id,digest_type,project_id,digest_date,period_start_utc,period_end_utc,generated_at,created_at,updated_at)
      VALUES($1,$2,'project',$3,'2026-01-01',$4::timestamptz - interval '1 day',$4,$4,$4,$4)`, [digest, first, project, at]);
    await db.pool.query(`INSERT INTO information_digest_items(id,space_id,digest_id,source_item_id,section,position,quota_slot,score,rationale,created_at) VALUES($1,$2,$3,$4,'interest',0,'interest',1,'r',$5)`, [randomUUID(), first, digest, id, at]);
    await new ReadingPreferences(db.pool).set({ spaceId: first, userId: me }, project, true);
    return { loseProject: () => db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, me]) };
  }
  const readOn = async (cursor?: string | null) => {
    const { status, body } = await get(`reading?limit=2${cursor ? `&cursor=${cursor}` : ""}`);
    expect(status, JSON.stringify(body)).toBe(200);
    return AllSpacesReadingPageSchema.parse(body);
  };

  it("starts again once a Project of a Space read to its end is closed to a person still in that Space", async () => {
    const { loseProject } = await projectReading("Project finding", minute(9));
    for (let i = 0; i < 5; i++) await reading(second, `R${i}`, minute(i));
    const start = await readOn();
    expect([titles(start), start.total]).toEqual([["Project finding", "R4"], 6]);
    // Nothing changed: the Space read to its end is counted, gives no row again and stops nothing.
    const kept = await readOn(start.next_cursor), end = await readOn(kept.next_cursor);
    expect([titles(kept), kept.total, titles(end), end.total, end.next_cursor]).toEqual([["R3", "R2"], 6, ["R1", "R0"], 6, null]);

    // While that Space cannot be read its place is kept, so the check is only put off.
    const read = ReadingService.prototype.listFrom;
    const down = vi.spyOn(ReadingService.prototype, "listFrom").mockImplementation(async function (this: ReadingService, ...args) {
      if (args[0].spaceId === first) throw new Error("connection lost");
      return read.apply(this, args);
    });
    await loseProject();
    const partial = await readOn(start.next_cursor);
    expect([titles(partial), partial.spaces.find(space => space.space_id === first)?.status]).toEqual([["R3", "R2"], "failed"]);
    down.mockRestore();
    for (const stale of [start.next_cursor, partial.next_cursor]) expect((await get(`reading?limit=2&cursor=${stale}`)).status).toBe(409);

    // The list read again has none of it, and then goes on to its end.
    const again = await readOn(), next = await readOn(again.next_cursor), last = await readOn(next.next_cursor);
    expect([titles(again), again.total, again.spaces.map(space => space.status)]).toEqual([["R4", "R3"], 5, ["ok", "ok"]]);
    expect([titles(next), titles(last), last.next_cursor]).toEqual([["R2", "R1"], ["R0"], null]);
  });

  it("goes on past a Space without a row, and starts again from an earlier release's cursor", async () => {
    for (let i = 0; i < 4; i++) await reading(second, `R${i}`, minute(i));
    const start = await readOn();
    const rest = await readOn(start.next_cursor);
    expect([titles(start), titles(rest), rest.next_cursor]).toEqual([["R3", "R2"], ["R1", "R0"], null]);
    const earlier = deflateRawSync(JSON.stringify({ user: me, spaces: { [first]: "done", [second]: "start" } })).toString("base64url");
    expect((await get(`reading?limit=2&cursor=${earlier}`)).status).toBe(409);
  });

  it("starts again when the membership ends, or the Space refuses, while a later page is read", async () => {
    for (let i = 0; i < 6; i++) await reading(i % 2 ? first : second, `R${i}`, minute(i));
    const { body } = await get("reading?limit=2");
    const read = ReadingService.prototype.listFrom;
    const during = (then: (space: string) => Promise<unknown>) => vi.spyOn(ReadingService.prototype, "listFrom").mockImplementation(async function (this: ReadingService, ...args) {
      const result = await read.apply(this, args);
      await then(args[0].spaceId);
      return result;
    });
    const next = () => get(`reading?limit=2&cursor=${body.next_cursor}`);
    during(async space => { if (space === first) throw new HttpError(403, "Module is off"); });
    expect((await next()).status).toBe(409);
    // A Space that only cannot be read now is still named, and the list goes on.
    during(async space => { if (space === first) throw new Error("connection lost"); });
    const partial = AllSpacesReadingPageSchema.parse((await next()).body);
    expect(partial.spaces).toContainEqual({ space_id: first, status: "failed", total: null });
    expect(partial.items.map(item => item.space_id)).toEqual([second, second]);
    during(async space => { if (space === first) await leave(first); });
    expect((await next()).status).toBe(409);
  });

  it("keeps the same material in two Spaces as two rows, each its own Space's to change", async () => {
    const link = "https://example.test/shared";
    for (const [space, at] of [[first, 1], [second, 2]] as const) {
      await reading(space, `In ${space}`, minute(at));
      await db.pool.query("UPDATE source_items SET canonical_uri=$1, reading_initial_hash='same' WHERE space_id=$2", [link, space]);
    }
    const { body } = await get("reading");
    expect(body.items.map((item: { space_id: string }) => item.space_id)).toEqual([second, first]);
    expect(new Set(body.items.map((item: { key: string }) => item.key)).size).toBe(1);
    await new ReadingService(db.pool).state({ spaceId: second, userId: me }, body.items[0].source_item_id, { read_status: "read" });
    expect((await get("reading")).body.items.map((item: { space_id: string }) => item.space_id)).toEqual([first]);
  });

  it("refuses another person's cursor", async () => {
    for (let i = 0; i < 3; i++) await reading(first, `R${i}`, minute(i));
    const { body } = await get("reading?limit=1");
    __setAuthIdentityForTests({ spaceId: first, userId: other });
    expect((await get(`reading?limit=1&cursor=${body.next_cursor}`)).status).toBe(422);
  });

  it("refuses to go on in a list asked another way", async () => {
    for (let i = 0; i < 3; i++) await reading(first, `R${i}`, minute(i));
    const { body } = await get("reading?limit=1");
    for (const other of ["sort=oldest", "view=all", "q=R", "favorite=only"]) {
      expect((await get(`reading?limit=1&${other}&cursor=${body.next_cursor}`)).status, other).toBe(409);
    }
  });

  // A Space's place moves on to the end of a page its rows lie around, here from R10 to R8 over R9: a row that a
  // changed filter then brings into that gap must not be passed over while the total counts it.
  describe("after a change of what its filter takes", () => {
    const idOf = async (title: string) => (await db.pool.query<{ id: string }>("SELECT id FROM source_items WHERE title=$1", [title])).rows[0]!.id;
    const star = async (title: string, favorite = true, space = first) => new SourceItemUserStateStore(db.pool).setFavorite({ spaceId: space, userId: me }, await idOf(title), favorite);
    const mark = async (title: string, change: ReadingStateRequest, space = first) => new ReadingService(db.pool).state({ spaceId: space, userId: me }, await idOf(title), change);
    const ask = (query: string, cursor?: string | null) => get(`reading?limit=2&${query}${cursor ? `&cursor=${cursor}` : ""}`);
    /** The first page is R10 of the first Space and R8 of the second; R7 is still to come. */
    async function begun(query: string) {
      const { status, body } = await ask(query);
      expect([status, titles(body), body.total, typeof body.next_cursor]).toEqual([200, ["R10", "R8"], 3, "string"]);
      return body.next_cursor as string;
    }
    /** Every row from the start, once, as many as the total says. */
    async function whole(query: string, expected: string[]) {
      const seen: unknown[] = [];
      let cursor: string | null = null;
      do {
        const { status, body } = await ask(query, cursor);
        expect([status, body.total]).toEqual([200, expected.length]);
        seen.push(...titles(body));
        cursor = body.next_cursor;
      } while (cursor);
      expect(seen).toEqual(expected);
    }
    beforeEach(async () => {
      for (const [space, n] of [[first, 10], [first, 9], [second, 8], [first, 7]] as const) await reading(space, `R${n}`, minute(n));
    });

    it("starts again when an earlier row became a favorite", async () => {
      for (const title of ["R10", "R7"]) await star(title);
      await star("R8", true, second);
      for (const query of ["favorite=only", "favorite=only&view=all"]) {
        const cursor = await begun(query);
        // What the person read, opened or left unread is not the filter's: the list goes on.
        await mark("R10", { read_status: "skimmed" });
        expect(titles((await ask(query, cursor)).body)).toEqual(["R7"]);

        await star("R9");
        expect((await ask(query, cursor)).status).toBe(409);
        await whole(query, ["R10", "R9", "R8", "R7"]);
        await star("R9", false);
      }
    });

    it("puts the check off while the changed Space cannot be read", async () => {
      for (const n of [6, 5, 4]) await reading(second, `R${n}`, minute(n));
      for (const title of ["R10", "R7"]) await star(title);
      for (const title of ["R8", "R6", "R5", "R4"]) await star(title, true, second);
      const start = (await ask("favorite=only")).body;
      expect([titles(start), start.total]).toEqual([["R10", "R8"], 6]);
      const read = ReadingService.prototype.listFrom;
      const down = vi.spyOn(ReadingService.prototype, "listFrom").mockImplementation(async function (this: ReadingService, ...args) {
        if (args[0].spaceId === first) throw new Error("connection lost");
        return read.apply(this, args);
      });
      const partial = (await ask("favorite=only", start.next_cursor)).body;
      expect(titles(partial)).toEqual(["R6", "R5"]);
      down.mockRestore();
      // Nothing changed: the Space goes on from its own place.
      const recovered = (await ask("favorite=only", partial.next_cursor)).body;
      expect([titles(recovered), recovered.total, recovered.next_cursor]).toEqual([["R7", "R4"], 6, null]);
      await star("R9");
      expect((await ask("favorite=only", partial.next_cursor)).status).toBe(409);
      await whole("favorite=only", ["R10", "R9", "R8", "R7", "R6", "R5", "R4"]);
    });

    it("starts again when an earlier row was marked read in the list of read material", async () => {
      for (const title of ["R10", "R7"]) await mark(title, { read_status: "read" });
      await mark("R8", { read_status: "read" }, second);
      const cursor = await begun("view=read");
      await mark("R9", { read_status: "read" });
      expect((await ask("view=read", cursor)).status).toBe(409);
      await whole("view=read", ["R10", "R9", "R8", "R7"]);
    });

    it("starts again when an earlier row is to be read again", async () => {
      for (const [away, back] of [[{ read_status: "read" }, { read_status: "unread" }], [{ dismissed: true }, { dismissed: false }]] as ReadingStateRequest[][]) {
        await mark("R9", away!);
        const cursor = await begun("view=pending");
        await mark("R9", back!);
        expect((await ask("view=pending", cursor)).status).toBe(409);
        await whole("view=pending", ["R10", "R9", "R8", "R7"]);
      }
    });

    it("goes on while the person opens, stars, reads and dismisses its rows", async () => {
      await mark("R9", { read_status: "read" });
      // One read, and one dismissed, and both to be read again before this list began.
      await mark("R10", { read_status: "read" }); await mark("R10", { read_status: "unread" });
      await mark("R8", { dismissed: true }, second); await mark("R8", { dismissed: false }, second);
      const cursor = await begun("view=pending");
      await star("R10");
      await mark("R10", { read_status: "skimmed" });
      expect(titles((await ask("view=pending", cursor)).body)).toEqual(["R7"]);
      // "Mark read and next" at the end of the loaded rows, in either Space.
      await mark("R10", { read_status: "read" });
      await mark("R8", { read_status: "read" }, second);
      const { status, body } = await ask("view=pending", cursor);
      expect([status, titles(body), body.total, body.next_cursor]).toEqual([200, ["R7"], 1, null]);
      await mark("R7", { dismissed: true });
      expect((await ask("view=pending", cursor)).status).toBe(200);
    });

    it("gives the rows of a Space that had none, or none shown, when the list goes on", async () => {
      const third = randomUUID();
      await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Late','team',now(),now())", [third]);
      await membership(third, me);
      for (const n of [11, 1]) await reading(third, `R${n}`, minute(n));
      for (const title of ["R10", "R9", "R7"]) await star(title);
      const { body } = await ask("favorite=only");
      expect([titles(body), body.total]).toEqual([["R10", "R9"], 3]);
      // The second Space was empty and stays so for a page; the third gets a row before and one after the shown ones.
      await star("R11", true, third); await star("R1", true, third);
      const next = (await ask("favorite=only", body.next_cursor)).body;
      expect([titles(next), next.total]).toEqual([["R11", "R7"], 5]);
      await star("R8", true, second);
      const last = (await ask("favorite=only", next.next_cursor)).body;
      expect([titles(last), last.total, last.next_cursor]).toEqual([["R8", "R1"], 6, null]);
    });
  });

  /** `count` more Spaces of the person, and items by the index of their Space; `link` makes the key a capture's 64 hex digits. */
  async function manySpaces(count: number, items: { space: number; at: string; link?: string }[]) {
    const ids = Array.from({ length: count }, (): string => randomUUID());
    await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) SELECT id,'Many','team',now(),now() FROM unnest($1::text[]) id", [ids]);
    await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
      SELECT gen_random_uuid()::text,id,$2,'member','active',now(),now() FROM unnest($1::text[]) id`, [ids, me]);
    const rows = items.map(item => ({ id: randomUUID() as string, digest: randomUUID(), entry: randomUUID(), space: ids[item.space], at: item.at, link: item.link ?? null, day: `20${10 + digestDay++ % 80}-01-01` }));
    const each = "jsonb_to_recordset($1::jsonb) AS r(id text,digest text,entry text,space text,at timestamptz,link text,day text)";
    await db.pool.query(`INSERT INTO source_items(id,space_id,owner_user_id,created_by_user_id,visibility,item_type,title,canonical_uri,source_uri,content_hash,content_state,retention_policy,reading_initial_hash,first_seen_at,last_seen_at,created_at,updated_at)
      SELECT id,space,$2,$2,'private','external_url',id,COALESCE(link,'https://example.test/'||id),'https://example.test/'||id,'hash','metadata_only','metadata_only',CASE WHEN link IS NOT NULL THEN 'same' END,at,at,at,at FROM ${each}`, [JSON.stringify(rows), me]);
    await db.pool.query(`INSERT INTO information_digests(id,space_id,digest_type,owner_user_id,digest_date,period_start_utc,period_end_utc,generated_at,created_at,updated_at)
      SELECT digest,space,'personal',$2,day,at - interval '1 day',at,at,at,at FROM ${each}`, [JSON.stringify(rows), me]);
    await db.pool.query(`INSERT INTO information_digest_items(id,space_id,digest_id,source_item_id,section,position,quota_slot,score,rationale,created_at)
      SELECT entry,space,digest,id,'interest',0,'interest',1,'r',at FROM ${each}`, [JSON.stringify(rows)]);
    return { ids, rows };
  }
  /** Every page to the end: each cursor is one the protocol and an 8 KB request line take. */
  async function readAll(query: string, total: number, onPage: (index: number, cursor: string) => Promise<void> = async () => {}) {
    const seen: { space_id: string; source_item_id: string }[] = [];
    let cursor: string | null = null;
    for (let index = 0; index === 0 || cursor; index++) {
      const { status, body } = await get(`reading?${query}${cursor ? `&cursor=${cursor}` : ""}`);
      expect(status, JSON.stringify(body)).toBe(200);
      const parsed = AllSpacesReadingPageSchema.parse(body);
      expect(parsed.total).toBe(total);
      seen.push(...parsed.items);
      cursor = parsed.next_cursor;
      if (!cursor) break;
      expect(AllSpacesReadingQuerySchema.safeParse({ cursor }).success).toBe(true);
      expect(cursor.length).toBeLessThan(6_500);
      expect(encodeURIComponent(cursor)).toBe(cursor);
      await onPage(index, cursor);
    }
    return seen.map(item => item.source_item_id);
  }

  it("goes on over 161 Spaces of which 120 are read to their end, and still checks those", async () => {
    // 120 Spaces with one newer row each, 41 with an older one: after 120 rows the first are ended and the others not begun.
    const items = Array.from({ length: 161 }, (_, space) => ({ space, at: new Date(Date.UTC(2026, 0, 2) - space * 60_000).toISOString(), link: `https://example.test/${space}` }));
    const { ids, rows } = await manySpaces(161, items);
    let middle = "";
    expect(await readAll("limit=40", 161, async (index, cursor) => { if (index === 2) middle = cursor; })).toEqual(rows.map(row => row.id));

    const read = ReadingService.prototype.listFrom;
    const from = async (cursor: string) => get(`reading?limit=40&cursor=${cursor}`);
    // An ended and a not yet begun Space cannot be read for one page; the first goes on being checked, the second gives its rows late.
    const down = vi.spyOn(ReadingService.prototype, "listFrom").mockImplementation(async function (this: ReadingService, ...args) {
      if ([ids[5], ids[120]].includes(args[0].spaceId)) throw new Error("connection lost");
      return read.apply(this, args);
    });
    const partial = (await get(`reading?limit=20&cursor=${middle}`)).body;
    down.mockRestore();
    expect(partial.items.map((item: { source_item_id: string }) => item.source_item_id)).toEqual(rows.slice(121, 141).map(row => row.id));
    const recovered = (await from(partial.next_cursor)).body;
    expect(recovered.items.map((item: { source_item_id: string }) => item.source_item_id)).toEqual([rows[120], ...rows.slice(141)].map(row => row!.id));
    expect([recovered.total, recovered.next_cursor]).toEqual([161, null]);

    // What the person may read in one ended Space changed: neither cursor goes on.
    await db.pool.query("UPDATE source_items SET deleted_at=now() WHERE id=$1", [rows[5]!.id]);
    for (const stale of [middle, partial.next_cursor]) expect((await from(stale)).status).toBe(409);
  }, 120_000);

  it("shows every row once however the Spaces' rows interleave", async () => {
    const spaces = 12, same = minute(5), micro = (n: number) => `2026-01-01T12:00:00.000${String(n).padStart(3, "0")}Z`;
    const each = (rows: number, item: (space: number, row: number) => { at: string; link?: string }) =>
      Array.from({ length: spaces * rows }, (_, i) => ({ space: i % spaces, ...item(i % spaces, Math.floor(i / spaces)) }));
    const layouts = {
      "every Space partly read": each(3, (space, row) => ({ at: new Date(Date.UTC(2026, 0, 1) + (row * spaces + space) * 1000).toISOString(), link: `https://example.test/${space}/${row}` })),
      "all at one time, with two kinds of key": each(3, (space, row) => ({ at: same, ...(row % 2 ? { link: `https://example.test/${space}/${row}` } : {}) })),
      "within one millisecond": each(3, (space, row) => ({ at: micro((space * 7 + row * 311) % 997) })),
      "the same material in every Space": each(3, (_, row) => ({ at: same, link: `https://example.test/${row}` })),
    };
    for (const [name, items] of Object.entries(layouts)) {
      await db.pool.query("UPDATE space_memberships SET status='removed' WHERE user_id=$1", [me]);
      const { rows } = await manySpaces(spaces, items);
      for (const sort of ["newest", "oldest"]) {
        const seen = await readAll(`limit=7&sort=${sort}`, rows.length);
        expect(seen.length, `${name}, ${sort}`).toBe(rows.length);
        expect(new Set(seen), `${name}, ${sort}`).toEqual(new Set(rows.map(row => row.id)));
        const at = new Map(rows.map(row => [row.id, row.at])), times = seen.map(id => at.get(id)!);
        expect(times, `${name}, ${sort}`).toEqual(sort === "oldest" ? [...times].sort() : [...times].sort().reverse());
      }
    }
  }, 120_000);
});
