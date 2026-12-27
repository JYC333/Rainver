import { randomUUID } from "node:crypto";
import type { MyNotesPage, MyNotesQuery } from "@rainver/protocol";
import pg from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { readNoteView } from "../src/modules/knowledge/noteViewReads.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { myNotesByOffset } from "./support/myNotesByOffset.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
const user = randomUUID(), other = randomUUID();
const home = randomUUID(), team = randomUUID(), club = randomUUID();
/** Of the team: one the person writes in, one they only read, one they do not know. */
const writes = randomUUID(), views = randomUUID(), unknown = randomUUID();
let folder = "", shelf = "";

interface Seed { space?: string; n?: number; owner?: string; visibility?: string; access?: string; project?: string; status?: string; at?: number; from?: "restricted" | "note"; title?: string; text?: string; tag?: string; folder?: string; rank?: number }

/** `n` Notes of one kind, all of the same time. */
async function seed(notes: Seed[]) {
  const rows = notes.flatMap(({ n = 1, ...note }) => Array.from({ length: n }, () => ({ id: randomUUID(), space: home, owner: user, visibility: "private",
    access: "full", status: "active", at: 0, title: "Note", text: "Body", rank: 0, ...note })));
  const from = `FROM jsonb_to_recordset($1::jsonb) AS s(id text, space text, owner text, visibility text, access text, project text, status text, at int, "from" text, title text, text text, folder text, rank int)`;
  const run = (sql: string) => db.pool.query(sql, [JSON.stringify(rows)]);
  await run(`INSERT INTO space_objects (id,space_id,object_type,title,visibility,access_level,owner_user_id,primary_project_id,created_at,updated_at)
    SELECT id,space,'note',title,visibility,access,owner,project,now(),date_trunc('day', now()) - s.at * interval '1 hour' + interval '0.123457 second' ${from}`);
  await run(`INSERT INTO notes (object_id,space_id,status,version,content_format,content_schema_version,content_json,plain_text)
    SELECT id,space,status,1,'prosemirror_json',1,'{"type":"doc","content":[]}',text ${from}`);
  await run(`INSERT INTO note_tags (space_id,note_id,tag,from_body)
    SELECT space,id,tag,true FROM jsonb_to_recordset($1::jsonb) AS s(id text, space text, tag text) WHERE tag IS NOT NULL`);
  await run(`INSERT INTO provenance_links (id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
    SELECT gen_random_uuid()::text,space,'note',id,CASE s."from" WHEN 'note' THEN 'note' ELSE 'source_item' END,
      CASE s."from" WHEN 'note' THEN (SELECT object_id FROM notes n WHERE n.space_id=s.space AND NOT EXISTS (SELECT 1 FROM provenance_links p WHERE p.target_id=n.object_id) LIMIT 1) ELSE gen_random_uuid()::text END,
      CASE s."from" WHEN 'note' THEN '{}'::jsonb ELSE jsonb_build_object('source_connection_ids', jsonb_build_array(gen_random_uuid()::text)) END,now() ${from} WHERE s."from" IS NOT NULL`);
  await run(`INSERT INTO note_collection_items (id,space_id,collection_id,note_id,sort_order,created_at)
    SELECT gen_random_uuid()::text,space,folder,id,rank,now() ${from} WHERE folder IS NOT NULL`);
  return rows.map(row => row.id);
}

beforeAll(async () => {
  if (!db.available) return;
  await seedSpaceOwnerProject(db.pool, { space: home, owner: user, project: randomUUID(), spaceType: "personal" });
  await seedSpaceOwnerProject(db.pool, { space: team, owner: other, project: views, spaceType: "team" });
  await db.pool.query("INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Club','team',now(),now())", [club]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
    SELECT gen_random_uuid()::text,id,$2,'member','active',now(),now() FROM unnest($1::varchar[]) id`, [[team, club], user]);
  await db.pool.query(`INSERT INTO projects (id,space_id,name,status,owner_user_id,created_at,updated_at)
    SELECT id,$2,id,'active',$3,now(),now() FROM unnest($1::varchar[]) id`, [[writes, unknown], team, other]);
  await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$3,$4,$6,'member','active',now(),now()), ($2,$3,$5,$6,'viewer','active',now(),now())`, [randomUUID(), randomUUID(), team, writes, views, user]);
  const repo = new PgKnowledgeRepository(db.pool), own = { spaceId: home, userId: user };
  folder = String((await repo.createNoteCollection(own, { name: "Mine" })).id);
  shelf = String((await repo.createNoteCollection({ spaceId: club, userId: user }, { name: "Shelf" })).id);

  const shared = { space: team, owner: other, visibility: "space_shared" };
  await seed([{ n: 40, at: 3, title: "Same time" }, { n: 3, at: 4, text: "a rate_100% body #field", tag: "field" }]);
  const [placed] = await seed([{ space: club, visibility: "space_shared", owner: other, at: 1, title: "Placed by hand" }]);
  const hidden = await seed([{ folder, rank: 2, at: 5, title: "Taken out" }]);
  const starred = await seed([{ n: 2, at: 6 }, { ...shared, at: 6 }, { from: "restricted", at: 6 }, { ...shared, visibility: "private", at: 6 }]);
  await seed([
    // More withheld in a row than two pages hold, before what the person may read.
    { ...shared, n: 170, at: 1, from: "restricted", title: "Withheld" }, { ...shared, n: 35, at: 1, title: "Same time" },
    { ...shared, n: 4, at: 2, from: "note", title: "Drawn from a Note" },
    { ...shared, n: 3, at: 2, project: writes }, { ...shared, n: 3, at: 2, project: views }, { ...shared, n: 3, at: 2, project: unknown },
    { ...shared, n: 3, at: 2, access: "summary" }, { ...shared, n: 3, at: 2, visibility: "private" }, { ...shared, n: 2, at: 2, owner: user, access: "summary" },
    { space: club, owner: other, visibility: "space_shared", n: 5, at: 2, folder: shelf }, { space: club, n: 5, at: 24 * 60, folder: shelf },
    { n: 60, at: 7, folder, rank: 1 }, { n: 20, at: 7, folder, rank: 1, from: "restricted" }, { n: 9, at: 8, folder, rank: 0 },
    { n: 35, at: 2, status: "archived" }, { n: 2, at: 2, status: "archived", from: "restricted" }, { n: 3, at: 2, status: "deleted" },
  ]);
  await db.pool.query("INSERT INTO note_organizers (user_id,state) VALUES ($1,$2)", [user, JSON.stringify({
    favorites: Object.fromEntries(starred.map(id => [id, true])),
    folders: { [folder]: { [placed!]: { removed: false, position: 0.5 }, [hidden[0]!]: { removed: true, position: 0 } } },
  })]);
});

/** Reads as the repository does, for one filter: `myNotes`, and what the graph and the folder's order take whole. */
const page = async (filter: MyNotesQuery): Promise<MyNotesPage> => {
  const read = await new PgKnowledgeRepository(db.pool).myNotes(user, filter);
  return { ...read, items: read.items.map(({ excerpt, visibility, owner_user_id: _owner, ...row }) => { expect([excerpt, visibility]).toEqual([expect.any(String), expect.any(String)]); return row; }) };
};
const whole = (filter: MyNotesQuery) =>
  (new PgKnowledgeRepository(db.pool) as unknown as { readMyNotes(user: string, filter: MyNotesQuery, all: true): Promise<MyNotesPage> }).readMyNotes(user, filter, true);

async function pages(filter: MyNotesQuery, read: (filter: MyNotesQuery) => Promise<MyNotesPage>) {
  const found: MyNotesPage[] = [];
  for (let next = filter; ;) {
    const got = await read(next);
    found.push(got);
    const last = got.items.at(-1);
    if (!got.has_more || !last) return found;
    next = { ...filter, before: last.updated_at, after_id: last.id, ...filter.personal_folder && { after_rank: last.position! } };
  }
}

describe("My Notes", () => {
  it.each<[string, () => MyNotesQuery, number]>([
    ["everything", () => ({}), 100],
    ["recent", () => ({ view: "recent" }), 100],
    ["favorites", () => ({ view: "favorites" }), 3],
    ["one Space", () => ({ source: team }), 30],
    ["a Project it writes in", () => ({ project: writes }), 3],
    ["a Project it does not know", () => ({ project: unknown }), 0],
    ["a source folder", () => ({ folder: shelf }), 10],
    ["a personal folder", () => ({ personal_folder: folder }), 70],
    ["archived", () => ({ status: "archived" }), 35],
    ["deleted", () => ({ status: "deleted" }), 3],
    ["text", () => ({ q: "rate_100%" }), 3],
    ["a title", () => ({ q: "same time" }), 75],
    ["a tag", () => ({ tag: "#field" }), 3],
  ])("reads what it read, in the same order, page by page and whole: %s", async (_name, filter, atLeast) => {
    const now = await pages(filter(), page);
    expect(now).toEqual(await pages(filter(), next => myNotesByOffset(db.pool, user, next, false)));
    const all = await whole(filter());
    expect(all).toEqual(await myNotesByOffset(db.pool, user, filter(), true));
    const ids = now.flatMap(each => each.items.map(row => row.id));
    expect(ids).toEqual(all.items.map(row => row.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(atLeast);
    if (!atLeast) expect(ids).toEqual([]);
  });

  it("lists the first words of a Note, and pages by title", async () => {
    const repo = new PgKnowledgeRepository(db.pool);
    const [ten, two] = await seed([{ title: "10. Later #order", text: "First\n\n  words", tag: "order" }, { title: "2. Sooner", text: "x".repeat(700), tag: "order", at: 1 }]);
    const byTitle = await repo.myNotes(user, { tag: "order", sort: "title" });
    expect(byTitle.items.map(row => row.id)).toEqual([two, ten]);
    expect(byTitle.items[1]!.excerpt).toBe("First words");
    // What was written first stays the summary; the list shows what the Note says now.
    await db.pool.query("UPDATE space_objects SET summary='Before the rewrite' WHERE id=$1", [ten]);
    expect((await repo.myNotes(user, { tag: "order", sort: "title" })).items[1]!.excerpt).toBe("First words");
    expect(byTitle.items[0]!.excerpt).toHaveLength(160);
    expect(byTitle.items.every(row => row.can_edit)).toBe(true);
    expect(await repo.myNotes(user, { tag: "order", sort: "title", offset: 1 })).toMatchObject({ items: [{ id: ten }], has_more: false });
    // From a number of Notes on and as many as asked for, in every order that has pages.
    for (const filter of [{}, { source: team }, { personal_folder: folder }, { source: team, sort: "title" as const }]) {
      const first = await repo.myNotes(user, { ...filter, limit: 25 }), next = await repo.myNotes(user, { ...filter, offset: 25, limit: 3 });
      const both = await repo.myNotes(user, { ...filter, limit: 28 });
      expect(both.items).toHaveLength(28);
      expect([...first.items, ...next.items]).toEqual(both.items);
      expect(both.has_more).toBe(true);
    }
    const titles: string[] = [];
    for (let offset = 0; ; offset += 30) {
      const read = await repo.myNotes(user, { source: team, sort: "title", offset });
      titles.push(...read.items.map(row => row.id));
      if (!read.has_more) break;
    }
    expect(new Set(titles)).toEqual(new Set((await whole({ source: team })).items.map(row => row.id)));
    await db.pool.query("DELETE FROM note_tags WHERE tag='order'");
  });

  it("lists only what its reader has in full, whose first words it shows", async () => {
    const [full] = await seed(["full", "summary"].map(access => ({ space: team, owner: other, visibility: "space_shared", access, title: "Budget outline" })));
    expect((await new PgKnowledgeRepository(db.pool).myNotes(user, { q: "Budget outline" })).items.map(row => row.id)).toEqual([full]);
  });

  it("lists what lies directly in a Project, or with its folders when asked, and holds a view to the same ones", async () => {
    const repo = new PgKnowledgeRepository(db.pool), project = randomUUID(), identity = { spaceId: home, userId: user };
    await db.pool.query("INSERT INTO projects (id,space_id,name,status,owner_user_id,created_at,updated_at) VALUES ($1,$2,'Thesis','active',$3,now(),now())", [project, home, user]);
    const created = await repo.createNote(identity, { title: "Own", visibility: "private", primary_project_id: project, content_json: { type: "doc", content: [] } });
    const root = (await repo.myNotesOrganizer(user)).folders.find(row => row.project_id === project)!;
    const sub = String((await repo.createNoteCollection(identity, { name: "Chapters", parent_id: root.id })).id);
    const inFolder = await repo.createNote(identity, { title: "Chapter", visibility: "private", collection_id: sub, content_json: { type: "doc", content: [] } });
    // Created in the Project, and still its creator's alone.
    expect((await repo.myNotes(user, { folder: sub })).items).toMatchObject([{ id: inFolder.id, project_id: project, visibility: "private", owner_user_id: user }]);
    const [filed] = await seed([{ title: "Filed from elsewhere", project: null as never, folder: sub }]);
    const listed = (await repo.myNotes(user, { project })).items.map(row => row.id);
    expect(listed).toEqual([created.id]);
    const all = (await repo.myNotes(user, { project, subfolders: "true" })).items;
    expect(new Set(all.map(row => row.id))).toEqual(new Set([created.id, inFolder.id, filed]));
    expect(all.find(row => row.id === inFolder.id)?.folder_id).toBe(sub);
    expect((await readNoteView(db.pool, user, null, { mode: "board", sort: "recent", project, subfolders: "true" }, 0)).items).toHaveLength(3);
    const view = await readNoteView(db.pool, user, null, { mode: "board", sort: "recent", project }, 0);
    expect(new Set(view.items.map(row => row.id))).toEqual(new Set(listed));
    expect((await readNoteView(db.pool, user, null, { mode: "table", sort: "recent", folder: sub }, 0)).items).toHaveLength(2);
    expect((await readNoteView(db.pool, user, null, { mode: "table", sort: "recent", project: unknown }, 0)).items).toEqual([]);
    expect((await readNoteView(db.pool, user, null, { mode: "list", sort: "recent", favorites: "true" }, 0)).items).toHaveLength(3);
  });

  it("tells which it may edit", async () => {
    const rows = (await pages({ source: team }, page)).flatMap(each => each.items);
    const editable = (project: string | null) => new Set(rows.filter(row => row.project_id === project).map(row => row.can_edit));
    expect(editable(writes)).toEqual(new Set([true]));
    expect(editable(views)).toEqual(new Set([false]));
    expect(rows.some(row => row.title === "Withheld")).toBe(false);
  });

  it("asks the database no more for many Notes than for few, in one snapshot", async () => {
    const query = pg.Client.prototype.query;
    const statements = async (read: () => Promise<unknown>) => {
      const sent: string[] = [];
      using _trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        if (typeof args[0] === "string") sent.push(args[0]);
        return Reflect.apply(query, this, args);
      } as typeof query);
      await read();
      expect(sent.filter(sql => sql.startsWith("SET TRANSACTION"))).toEqual(["SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"]);
      expect(sent.filter(sql => sql === "BEGIN")).toHaveLength(1);
      return { bodies: sent.filter(sql => sql.includes("AS blocks")).length, others: sent.filter(sql => !sql.includes("AS blocks")).length };
    };
    const repo = new PgKnowledgeRepository(db.pool);
    const reads = {
      list: () => repo.myNotes(user, {}),
      folder: () => repo.personalFolderOrder(user, folder),
      global: () => repo.personalGraph(user, { depth: 1 }),
    };
    const measure = async () => ({ list: await statements(reads.list), folder: await statements(reads.folder), global: await statements(reads.global) });
    const few = await measure();
    await seed([{ n: 900, at: 9, folder, rank: 3 }, { space: team, owner: other, visibility: "space_shared", n: 300, at: 9 }]);
    const many = await measure();
    expect(many.list).toEqual(few.list);
    expect(many.folder).toEqual(few.folder);
    expect(many.global.others).toBe(few.global.others);
    // None of them refers to anything, so not one body is opened.
    expect([few.global.bodies, many.global.bodies]).toEqual([0, 0]);
    expect((await repo.personalFolderOrder(user, folder)).length).toBeGreaterThan(900);
  });
});
