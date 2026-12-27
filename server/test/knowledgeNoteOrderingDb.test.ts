import { GraphProjectionSchema } from "@rainver/protocol";
import { seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { ensureProjectNotesFolder } from "../src/modules/knowledge/noteProjectFolders.js";
import { randomUUID } from "node:crypto";
import { insertKnowledgeItem, insertNoteCollection } from "./support/knowledgeFixtures.js";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import { withTransaction } from "../src/db/tx.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { persistNotesTreeReorder } from "../src/modules/knowledge/notesTreeReorder.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { useTestDatabase } from "./support/testDatabase.js";
import { resetTables } from "./support/resetTables.js";

// `note_collection_items.sort_order` is the display order. Append on create
// and move, and reposition explicitly for a drag within a folder. Do not
// write a hardcoded 0 and do not order notes newest-updated-first.

const SPACE = "11111111-1111-4111-8111-111111111111";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

let app: FastifyInstance | undefined;

const db = useTestDatabase(import.meta.filename, { max: 2 });

// Files share a worker: an identity or invoker left in a module-level
// seam would leak into whichever file runs next.
afterAll(() => {
  __setAuthIdentityForTests(null);
});

beforeAll(async () => {
  // Not `|| !app`. `app` is what this hook builds. Do not guard on it: the
  // hook returns before building it and every test takes its own `!app`
  // early return, reporting a pass without running.
  if (!db.available) return;
  __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
  app = buildModuleServer(loadConfig({
    SERVER_DATABASE_URL: db.connectionUri,
    SERVER_INTERNAL_TOKEN: "test-internal-token",
    RAINVER_HOME: "/tmp/rainver-note-ordering-test",
  }), [knowledgeModule]);
});

beforeEach(async () => {
  if (!db.available || !app) return;
  await resetTables(
    db.pool,
    ["notes", "note_collections", "note_collection_items", "space_objects", "space_memberships", "users", "spaces"],
    { cascade: true },
  );
  const now = new Date().toISOString();
  await db.pool.query(`INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Space','personal',$2,$2)`, [SPACE, now]);
  await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at, email, registration_source) VALUES ($1,'Owner','active',$2,$2, lower(gen_random_uuid()::text || '@test.invalid'), 'system')`, [USER, now]);
  await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',$4,$4)`, [randomUUID(), SPACE, USER, now]);
});

interface ListedNote {
  id: string;
  placements: Array<{ collection_id: string; sort_order: number }>;
}

function listedItems(listed: unknown): ListedNote[] {
  return (listed as { items: ListedNote[] }).items;
}

/** A note's order *within one folder*: with several placements there is no
 * single "the" sort order to assert against. */
function placementOrder(note: ListedNote, collectionId: string): number | undefined {
  return note.placements.find((placement) => placement.collection_id === collectionId)?.sort_order;
}

describe("PgKnowledgeRepository note ordering (real Postgres)", () => {
  it("browses active notes by person, filters before paging and rechecks source access", async () => {
    if (!db.available || !app) return;
    const team = randomUUID();
    const repo = new PgKnowledgeRepository(db.pool);
    await db.pool.query("INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Team','team',now(),now())", [team]);
    await db.pool.query("INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at) VALUES ($1,$2,$3,'owner','active',now(),now())", [randomUUID(), team, USER]);
    const origin = { userId: USER, spaceId: team };
    const match = await repo.createNote(origin, { title: "Team idea", plain_text: "rate_100%" });
    const hidden = await repo.createNote(origin, { title: "Hidden" });
    const other = randomUUID();
    await db.pool.query(`INSERT INTO users (id,display_name,status,created_at,updated_at,email,registration_source)
      VALUES ($1,'Other','active',now(),now(),'other@test.invalid','system')`, [other]);
    await db.pool.query("UPDATE space_objects SET visibility='private',owner_user_id=$2,created_by_user_id=$2 WHERE id=$1", [hidden.id, other]);
    await db.pool.query(`WITH seeded AS (
      INSERT INTO space_objects (id,space_id,object_type,title,owner_user_id,created_at,updated_at)
      SELECT gen_random_uuid()::text,$1,'note','Personal ' || i,$2,now(),now() FROM generate_series(1,30) i
      RETURNING id,space_id
    ) INSERT INTO notes (object_id,space_id,content_format,content_schema_version,plain_text)
      SELECT id,space_id,'plain',1,'rateX100X' FROM seeded`, [SPACE, USER]);
    await db.pool.query("UPDATE space_objects SET updated_at='2026-10-01T10:00:00.123456Z'");
    const read = (q = "") => app!.inject({ method: "GET", url: "/api/v1/me/notes" + q, headers: { "x-rainver-space-id": "irrelevant" } });
    const first = await read();
    expect(first.statusCode, first.body).toBe(200);
    expect(first.headers["cache-control"]).toContain("no-store");
    const page = first.json();
    expect(page.items).toHaveLength(30);
    expect(page.has_more).toBe(true);
    const last = page.items.at(-1);
    const next = (await read(`?before=${last.updated_at}&after_id=${last.id}`)).json();
    expect(next.has_more).toBe(false);
    expect(next.items).toHaveLength(1);
    expect(new Set([...page.items, ...next.items].map(row => row.id)).size).toBe(31);
    const wanted = [{ id: match.id, title: "Team idea", space_id: team, space_name: "Team", updated_at: last.updated_at }];
    for (const q of ["?q=rate_", "?source=" + team, "?starred=" + match.id + "," + hidden.id]) {
      expect((await read(q)).json().items).toMatchObject(wanted);
    }
    expect((await read("?after_id=missing")).statusCode).toBe(422);
    await db.pool.query("DELETE FROM space_memberships WHERE space_id=$1", [team]);
    expect((await read("?starred=" + match.id)).json().items).toEqual([]);
    expect((await read("?q=rate_")).json().items).toEqual([]);
  });

  it("moves across both sides of a tied personal folder page without losing rows", async () => {
    if (!db.available || !app) return;
    const repo = new PgKnowledgeRepository(db.pool);
    const identity = { spaceId: SPACE, userId: USER };
    const folder = String((await repo.createNoteCollection(identity, { name: "Ties" })).id);
    await db.pool.query(`WITH seeded AS (
      INSERT INTO space_objects (id,space_id,object_type,title,owner_user_id,created_at,updated_at)
      SELECT gen_random_uuid()::text,$1,'note','Tie ' || i,$2,now(),now() FROM generate_series(1,32) i
      RETURNING id,space_id
    ), inserted AS (
      INSERT INTO notes (object_id,space_id,content_format,content_schema_version,plain_text)
      SELECT id,space_id,'plain',1,'' FROM seeded RETURNING object_id,space_id
    ) INSERT INTO note_collection_items (id,space_id,collection_id,note_id,sort_order,created_at)
      SELECT gen_random_uuid()::text,space_id,$3,object_id,1,now() FROM inserted`, [SPACE, USER, folder]);
    const order = async () => {
      const first = await repo.myNotes(USER, { personal_folder: folder });
      const last = first.items.at(-1)!;
      const next = await repo.myNotes(USER, { personal_folder: folder, before: last.updated_at, after_id: last.id, after_rank: last.position! });
      expect([first.items.length, first.has_more, next.items.length, next.has_more]).toEqual([30, true, 2, false]);
      return [...first.items, ...next.items].map(row => row.id);
    };
    const initial = await order();
    for (const direction of ["down", "up"]) {
      const result = await app.inject({ method: "PATCH", url: "/api/v1/me/notes/organizer", headers: { "idempotency-key": randomUUID() },
        payload: { kind: "reorder", folder, direction, note: { id: initial[29], space_id: SPACE } } });
      expect(result.statusCode, result.body).toBe(200);
      expect(await order()).toEqual(direction === "down" ? [...initial.slice(0, 29), initial[30], initial[29], initial[31]] : initial);
    }
  });

  it("keeps organizer pointers private and re-authorizes Project Notes and trash in their source", async () => {
    if (!db.available || !app) return;
    const repo = new PgKnowledgeRepository(db.pool);
    const personal = { spaceId: SPACE, userId: USER };
    const owner = randomUUID(), team = randomUUID(), project = randomUUID(), otherPersonal = randomUUID();
    await seedSpaceOwnerProject(db.pool, { space: team, owner, project, spaceType: "team", projectName: "Source Project" });
    await db.pool.query("INSERT INTO spaces (id,name,type,created_at,updated_at) VALUES ($1,'Other Personal','personal',now(),now())", [otherPersonal]);
    for (const [space, person, role] of [[team, USER, "member"], [otherPersonal, owner, "owner"]]) {
      await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
        VALUES ($1,$2,$3,$4,'active',now(),now())`, [randomUUID(), space, person, role]);
    }
    await db.pool.query(`INSERT INTO project_members (id,space_id,project_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), team, project, USER]);
    const projectFolder = await withTransaction(db.pool, tx => ensureProjectNotesFolder(tx, team, project));
    const foreign = await repo.createNote({ spaceId: team, userId: owner }, {
      title: "Project page", plain_text: "A permitted #设计 tag", primary_project_id: project, collection_id: projectFolder,
    });
    const hidden = await repo.createNote({ spaceId: team, userId: owner }, { title: "Owner private", visibility: "private" });
    const folder = await repo.createNoteCollection(personal, { name: "First" });
    const child = await repo.createNoteCollection(personal, { name: "Second", parent_id: folder.id });
    const native = await repo.createNote(personal, { title: "Original personal placement", visibility: "private", collection_id: folder.id });
    const inbox = await insertNoteCollection(db.pool, { space: SPACE, name: "Inbox" });
    await db.pool.query("UPDATE note_collections SET system_role='inbox', is_system=true WHERE id=$1", [inbox]);
    const shelf = await insertNoteCollection(db.pool, { space: SPACE, name: "Projects" });
    await db.pool.query("UPDATE note_collections SET system_role='projects_root', is_system=true WHERE id=$1", [shelf]);
    const ordinary = await repo.createNoteCollection(personal, { name: "Under Projects", parent_id: shelf });
    const teamFolder = await insertNoteCollection(db.pool, { space: team, name: "Team folder" });
    const inboxNote = await repo.createNote(personal, { title: "Incoming", collection_id: inbox });
    const fromInbox = await repo.createNoteCollection(personal, { name: "Existing Inbox subfolder", parent_id: inbox });
    const note = { id: foreign.id, space_id: team };
    const place = { kind: "place", note, folder: folder.id };
    const command = (payload: Record<string, unknown>, key = randomUUID()) => app!.inject({
      method: "PATCH", url: "/api/v1/me/notes/organizer", headers: { "idempotency-key": key }, payload,
    });
    const read = async (filters = "") => {
      const result = await app!.inject({ method: "GET", url: "/api/v1/me/notes" + filters });
      expect(result.statusCode, result.body).toBe(200);
      return result.json().items;
    };
    try {
      const organizer = await app!.inject({ method: "GET", url: "/api/v1/me/notes/organizer" });
      expect(organizer.json().inbox.id).toBe(inbox);
      expect(await read(`?folder=${inbox}`)).toMatchObject([{ id: inboxNote.id, can_read_content: true }]);
      expect(organizer.json().source_folders).toContainEqual(expect.objectContaining({ id: teamFolder, space_id: team }));
      expect(organizer.json().folders).not.toContainEqual(expect.objectContaining({ id: teamFolder }));
      expect(organizer.json().source_folders).not.toContainEqual(expect.objectContaining({ id: projectFolder }));
      expect(organizer.json().folders).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: ordinary.id, parent_id: null, project_id: null }),
        expect.objectContaining({ id: folder.id, parent_id: null }),
        expect.objectContaining({ id: child.id, parent_id: folder.id }),
        expect.objectContaining({ id: fromInbox.id, parent_id: null }),
        expect.objectContaining({ id: projectFolder, project_id: project }),
      ]));
      expect((await command({ ...place, note: { id: hidden.id, space_id: team } })).statusCode).toBe(404);
      expect((await command({ ...place, note: { ...note, space_id: SPACE } })).statusCode).toBe(404);
      expect((await command({ ...place, folder: projectFolder })).statusCode).toBe(404);
      const key = randomUUID();
      const receipt = await command(place, key);
      expect(receipt.statusCode, receipt.body).toBe(200);
      expect((await command(place, key)).statusCode).toBe(200);
      const concurrent = await Promise.all([
        command({ ...place, folder: child.id }),
        command({ ...place, position: -1 }),
      ]);
      expect(concurrent.map(response => response.statusCode)).toEqual([200, 200]);
      expect((await read(`?personal_folder=${folder.id}`)).map((row: { id: string }) => row.id)).toEqual([foreign.id, native.id]);
      expect((await read(`?tag=${encodeURIComponent("#设计")}&project=${project}&source=${team}&folder=${projectFolder}`))[0])
        .toMatchObject({ id: foreign.id, can_edit: false });
      expect((await command({ kind: "import_favorites", ids: [foreign.id, hidden.id] })).statusCode).toBe(200);
      expect((await read("?view=favorites")).map((row: { id: string }) => row.id)).toEqual([foreign.id]);
      expect((await command({ kind: "favorite", note, enabled: false })).statusCode).toBe(200);
      expect((await command({ kind: "import_favorites", ids: [foreign.id] })).statusCode).toBe(200);
      expect(await read("?view=favorites")).toEqual([]);
      expect((await command({ kind: "project", id: project, space_id: team, field: "pinned", enabled: true })).statusCode).toBe(200);
      expect((await command({ kind: "remove", note, folder: folder.id })).statusCode).toBe(200);
      expect((await read(`?personal_folder=${folder.id}`)).map((row: { id: string }) => row.id)).toEqual([native.id]);
      expect((await read(`?personal_folder=${child.id}`))[0]).toMatchObject({ id: foreign.id });
      const permission = await read(`?source=${team}&starred=${foreign.id}&status=active`);
      expect(permission).toMatchObject([{ id: foreign.id, can_read_content: true }]);
      expect(permission[0]).not.toHaveProperty("content_json");
      expect((await db.pool.query("SELECT id FROM content_access_logs WHERE resource_id=$1 AND viewer_user_id=$2", [foreign.id, USER])).rows).toHaveLength(0);
      __setAuthIdentityForTests({ spaceId: team, userId: USER });
      const detail = await app!.inject({ method: "GET", url: `/api/v1/knowledge/notes/${foreign.id}?editor=true` });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json()).toMatchObject({ id: foreign.id, current_user_can_edit: false });
      __setAuthIdentityForTests(personal);

      const lineage = randomUUID();
      await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
        VALUES($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
      [lineage, team, foreign.id, randomUUID(), JSON.stringify({ source_connection_ids: [randomUUID()] })]);
      expect(await read(`?personal_folder=${child.id}`)).toEqual([]);
      expect(await read("?q=Project%20page")).toEqual([]);
      expect(await read(`?tag=${encodeURIComponent("#设计")}`)).toEqual([]);
      await db.pool.query("DELETE FROM provenance_links WHERE id=$1", [lineage]);
      await expect(repo.updateNote({ userId: USER, spaceId: team }, String(foreign.id), { title: "Forbidden" })).rejects.toMatchObject({ statusCode: 404 });
      await expect(repo.updateNote(personal, String(foreign.id), { title: "Wrong Space" })).rejects.toMatchObject({ statusCode: 404 });

      await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, USER]);
      expect(await read(`?personal_folder=${child.id}`)).toEqual([]);
      const revoked = await app!.inject({ method: "GET", url: "/api/v1/me/notes/organizer" });
      expect(revoked.json().projects.some((row: { id: string }) => row.id === project)).toBe(false);

      __setAuthIdentityForTests({ spaceId: team, userId: owner });
      expect(await read("?view=favorites")).toEqual([]);
      expect((await read(`?project=${project}`))[0]).toMatchObject({ id: foreign.id, can_edit: true });
      const origin = { spaceId: team, userId: owner };
      expect(await repo.getNote(origin, String(foreign.id))).toMatchObject({
        title: "Project page", primary_project_id: project, placements: [{ collection_id: projectFolder }],
      });
      await repo.updateNote(origin, String(foreign.id), { status: "archived" });
      await repo.deleteNote(origin, String(foreign.id));
      const [trashed] = await read("?status=deleted");
      expect(trashed).toMatchObject({ id: foreign.id, project_id: project, restore_status: "archived" });

      __setAuthIdentityForTests(personal);
      expect(await read("?status=deleted")).toEqual([]);
      await db.pool.query("UPDATE project_members SET status='active' WHERE project_id=$1 AND user_id=$2", [project, USER]);
      expect((await read("?status=deleted"))[0]).toMatchObject({ id: foreign.id, can_edit: false });
      await repo.updateNote(origin, String(foreign.id), { status: trashed.restore_status });
      expect((await read("?status=archived"))[0]).toMatchObject({ id: foreign.id, project_id: project });
      await repo.updateNote(origin, String(foreign.id), { status: "active" });
      expect((await read(`?personal_folder=${child.id}`))[0]).toMatchObject({ id: foreign.id });
      const regained = await app!.inject({ method: "GET", url: "/api/v1/me/notes/organizer" });
      expect(regained.json().projects).toEqual(expect.arrayContaining([expect.objectContaining({ id: project, pinned: true })]));
    } finally {
      __setAuthIdentityForTests(personal);
    }
  });

  it("lists active Wiki items by default and pages across statuses when explicitly requested", async () => {
    if (!db.available || !app) return;
    for (const status of ["active", "archived"]) {
      await insertKnowledgeItem(db.pool, {
        id: randomUUID(), spaceId: SPACE, ownerUserId: USER, status,
        title: status, content: "Example", updatedAt: status === "active" ? "2026-01-02" : "2026-01-01",
      });
    }
    for (const [query, titles, total] of [
      ["", ["active"], 1],
      ["?status=archived", ["archived"], 1],
      ["?status=all", ["active", "archived"], 2],
      ["?status=all&limit=1&offset=1", ["archived"], 2],
    ] as const) {
      const response = await app.inject({ method: "GET", url: "/api/v1/knowledge/items" + query });
      expect(response.statusCode).toBe(200);
      expect(response.json().total).toBe(total);
      expect(response.json().items.map((item: { title: string }) => item.title)).toEqual(titles);
    }
  });

  it("searches note bodies and Knowledge item titles literally", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    for (const text of ["rate_100%", "rateX100X"]) {
      await repository.createNote(identity, { title: "Note", plain_text: text });
      await insertKnowledgeItem(db.pool, {
        id: randomUUID(), spaceId: SPACE, title: text, content: "Reference", ownerUserId: USER,
      });
    }
    for (const q of ["rate_", "100%"]) {
      const paging = { q, limit: 20, offset: 0, projectId: null, status: null };
      const notes = await repository.listNotes(identity, { ...paging, collectionId: null, collectionIds: null });
      const items = await repository.listItems(identity, { ...paging, knowledgeKind: null, visibility: null, projectFolderId: null });
      expect(notes.total).toBe(1);
      expect(items.total).toBe(1);
      expect(items.items).toEqual([expect.objectContaining({ title: "rate_100%" })]);
    }
  });

  it("appends newly created notes to the end of their folder in creation order", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    const folder = await insertNoteCollection(db.pool, { space: SPACE, name: "Folder" });

    const first = await repository.createNote(identity, { title: "First", collection_id: folder });
    const second = await repository.createNote(identity, { title: "Second", collection_id: folder });
    const third = await repository.createNote(identity, { title: "Third", collection_id: folder });

    const listed = await repository.listNotes(identity, { status: null, projectId: null, collectionId: folder, collectionIds: null, q: null, limit: 50, offset: 0 });
    const items = listedItems(listed);
    expect(items.map((item) => item.id)).toEqual([first.id, second.id, third.id]);
    expect(items.map((item) => placementOrder(item, folder))).toEqual([0, 1, 2]);
  });

  it("appends a note moved into a different folder after that folder's existing notes", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    const source = await insertNoteCollection(db.pool, { space: SPACE, name: "Source" });
    const target = await insertNoteCollection(db.pool, { space: SPACE, name: "Target" });

    await repository.createNote(identity, { title: "Already there", collection_id: target });
    const moved = await repository.createNote(identity, { title: "Moved note", collection_id: source }) as { id: string };
    await repository.updateNote(identity, moved.id, { collection_id: target });

    const listed = await repository.listNotes(identity, { status: null, projectId: null, collectionId: target, collectionIds: null, q: null, limit: 50, offset: 0 });
    const items = listedItems(listed);
    const last = items[items.length - 1]!;
    expect(last.id).toBe(moved.id);
    expect(placementOrder(last, target)).toBe(1);
  });

  it("repositions a note within its current folder without changing which folder it's in", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    const folder = await insertNoteCollection(db.pool, { space: SPACE, name: "Folder" });
    const a = await repository.createNote(identity, { title: "A", collection_id: folder }) as { id: string };
    const b = await repository.createNote(identity, { title: "B", collection_id: folder }) as { id: string };

    const before = await db.pool.query<{ id: string; updated_at: Date }>(
      `SELECT id, updated_at FROM space_objects WHERE id = ANY($1::varchar[]) ORDER BY id`,
      [[a.id, b.id]],
    );

    // Move "B" (currently sort_order 1) to the front, ahead of "A" in one
    // transaction, without turning the reorder into a content update.
    const result = await withTransaction(db.pool, (client) =>
      persistNotesTreeReorder(client, identity, {
        kind: "notes",
        updates: [
          { noteId: b.id, fromCollectionId: folder, collectionId: folder, sortOrder: 0 },
          { noteId: a.id, fromCollectionId: folder, collectionId: folder, sortOrder: 1 },
        ],
      }),
    );

    const listed = await repository.listNotes(identity, { status: null, projectId: null, collectionId: folder, collectionIds: null, q: null, limit: 50, offset: 0 });
    const items = (listed as { items: Array<{ id: string }> }).items;
    expect(result).toEqual({ kind: "notes", updated: 2 });
    expect(items.map((item) => item.id)).toEqual([b.id, a.id]);
    const after = await db.pool.query<{ id: string; updated_at: Date }>(
      `SELECT id, updated_at FROM space_objects WHERE id = ANY($1::varchar[]) ORDER BY id`,
      [[a.id, b.id]],
    );
    expect(after.rows).toEqual(before.rows);
  });

  it("rolls back the complete reorder when any destination collection is invalid", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    const folder = await insertNoteCollection(db.pool, { space: SPACE, name: "Folder" });
    const a = await repository.createNote(identity, { title: "A", collection_id: folder }) as { id: string };
    const b = await repository.createNote(identity, { title: "B", collection_id: folder }) as { id: string };

    await expect(withTransaction(db.pool, (client) =>
      persistNotesTreeReorder(client, identity, {
        kind: "notes",
        updates: [
          { noteId: b.id, fromCollectionId: folder, collectionId: folder, sortOrder: 0 },
          { noteId: a.id, fromCollectionId: folder, collectionId: randomUUID(), sortOrder: 0 },
        ],
      }),
    )).rejects.toMatchObject({ statusCode: 404 });

    const listed = await repository.listNotes(identity, { status: null, projectId: null, collectionId: folder, collectionIds: null, q: null, limit: 50, offset: 0 });
    const items = listedItems(listed);
    expect(items.map((item) => [item.id, placementOrder(item, folder)])).toEqual([
      [a.id, 0],
      [b.id, 1],
    ]);
  });

  it("persists a complete reorder through one public API request", async () => {
    if (!db.available || !app) return;
    const identity = { spaceId: SPACE, userId: USER };
    const repository = new PgKnowledgeRepository(db.pool);
    const folder = await insertNoteCollection(db.pool, { space: SPACE, name: "Folder" });
    const a = await repository.createNote(identity, { title: "A", collection_id: folder }) as { id: string };
    const b = await repository.createNote(identity, { title: "B", collection_id: folder }) as { id: string };

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/knowledge/notes/tree/reorder",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        kind: "notes",
        updates: [
          { note_id: b.id, from_collection_id: folder, collection_id: folder, sort_order: 0 },
          { note_id: a.id, from_collection_id: folder, collection_id: folder, sort_order: 1 },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "succeeded", data: { kind: "notes", updated: 2 } });
    const listed = await repository.listNotes(identity, { status: null, projectId: null, collectionId: folder, collectionIds: null, q: null, limit: 50, offset: 0 });
    expect((listed as { items: Array<{ id: string }> }).items.map((item) => item.id)).toEqual([b.id, a.id]);
  });

  it("rejects ambiguous duplicate positions at the API boundary", async () => {
    if (!db.available || !app) return;
    const collectionId = await insertNoteCollection(db.pool, { space: SPACE, name: "Duplicates" });
    const repository = new PgKnowledgeRepository(db.pool);
    const identity = { spaceId: SPACE, userId: USER };
    const first = await repository.createNote(identity, { title: "First", collection_id: collectionId });
    const second = await repository.createNote(identity, { title: "Second", collection_id: collectionId });
    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/knowledge/notes/tree/reorder",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        kind: "notes",
        updates: [
          { note_id: first.id, from_collection_id: collectionId, collection_id: collectionId, sort_order: 0 },
          { note_id: second.id, from_collection_id: collectionId, collection_id: collectionId, sort_order: 0 },
        ],
      },
    });

    expect(response.statusCode).toBe(422);
  });

  it("persists folder ordering through the shared tree reorder API", async () => {
    if (!db.available || !app) return;
    const first = await insertNoteCollection(db.pool, { space: SPACE, name: "First" });
    const second = await insertNoteCollection(db.pool, { space: SPACE, name: "Second" });

    const response = await app.inject({
      method: "PATCH",
      url: "/api/v1/knowledge/notes/tree/reorder",
      headers: { "idempotency-key": randomUUID() },
      payload: {
        kind: "collections",
        updates: [
          { id: second, parent_id: first, sort_order: 0 },
          { id: first, parent_id: null, sort_order: 0 },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "succeeded", data: { kind: "collections", updated: 2 } });
    const rows = await db.pool.query<{ id: string; parent_id: string | null; sort_order: number }>(
      `SELECT id,parent_id,sort_order FROM note_collections WHERE id = ANY($1::varchar[]) ORDER BY id`,
      [[first, second]],
    );
    expect(rows.rows).toEqual(expect.arrayContaining([
      { id: first, parent_id: null, sort_order: 0 },
      { id: second, parent_id: first, sort_order: 0 },
    ]));
  });
});

it("projects only mutually readable personal pointers, across status, source and membership changes", async () => {
  if (!db.available || !app) return;
  const repo = new PgKnowledgeRepository(db.pool);
  const team = randomUUID(), project = randomUUID(), owner = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space: team, owner, project, spaceType: "team" });
  const personal = { spaceId: SPACE, userId: USER }, origin = { spaceId: team, userId: owner };
  const membership = randomUUID();
  await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,'member','active',now(),now())`, [membership, team, USER]);
  await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), team, project, USER]);
  const paragraph = (text: string) => ({ type: "paragraph", attrs: { blockId: "field" }, content: [{ type: "text", text }] });
  const doc = (...content: unknown[]) => ({ type: "doc", content });
  const source = await repo.createNote(origin, {
    title: "Protected source", primary_project_id: project, content_json: doc(paragraph("Original text")),
  });
  const pointer = { spaceId: team, noteId: String(source.id), sourceBlockId: "field", version: 1 };
  const atom = (attrs: unknown) => ({ type: "notePointer", attrs, content: [{ type: "text", text: "Forged payload" }] });
  const block = (attrs: unknown) => ({ type: "paragraph", attrs: { blockId: "ref" }, content: [atom(attrs)] });
  const folder = String((await repo.createNoteCollection(personal, { name: "Field studies" })).id);
  const host = await repo.createNote(personal, { title: "Private journal", collection_id: folder,
    plain_text: "Forged payload", content_json: doc(block({ ...pointer, title: "Protected source" })) });
  const read = async (path: string, etag = "") => app!.inject({ method: "GET", url: "/api/v1/me/notes/" + path,
    headers: { "x-rainver-space-id": team, "if-none-match": etag } });
  const graph = async (root: unknown, filters = "") => {
    const response = await read("graph?root=" + root + filters);
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json();
    GraphProjectionSchema.parse(result.graph);
    return result;
  };
  const preview = (version = "", etag = "") => read("preview?host=" + host.id + "&hostSpace=" + SPACE +
    "&spaceId=" + team + "&noteId=" + source.id + "&sourceBlockId=field" + version, etag);
  const citations = async (root: unknown) => {
    const result = await read("graph?citations=only&root=" + root);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).not.toHaveProperty("graph");
    return result.json();
  };
  const stored = await db.pool.query(`SELECT n.content_json,n.plain_text,r.content_json AS revision,r.normalized_text
    FROM notes n JOIN note_revisions r ON n.object_id=r.note_id WHERE n.object_id=$1`, [host.id]);
  expect(stored.rows[0].content_json.content[0].content).toEqual([{ type: "notePointer", attrs: pointer }]);
  expect(JSON.stringify(stored.rows)).not.toMatch(/Forged|Protected|Original/);
  expect((await graph(host.id)).outgoing).toMatchObject([{ id: source.id, path: expect.stringContaining("#note-version-1-block-field") }]);
  expect((await graph(source.id)).incoming).toMatchObject([{ id: host.id, path: expect.stringContaining("#note-block-ref") }]);
  const reverse = { spaceId: SPACE, noteId: host.id, version: null, sourceBlockId: null };
  await repo.updateNote(origin, String(source.id), { content_json: doc(paragraph("Changed text"), block(reverse)) });
  expect((await read("preview?host=" + host.id + "&hostSpace=" + SPACE +
    "&spaceId=" + team + "&noteId=" + source.id + "&sourceBlockId=ref")).statusCode).toBe(404);
  const live = await preview();
  expect(live.json().text).toBe("Changed text");
  const validator = String(live.headers.etag);
  const reads = async () => (await db.pool.query(`SELECT count(*)::int AS count FROM content_access_logs
    WHERE space_id=$1 AND resource_id=$2 AND viewer_user_id=$3 AND access_type='detail_read'`, [team, source.id, USER])).rows[0].count;
  const before = await reads();
  expect(before).toBeGreaterThan(0);
  expect((await preview("", validator)).statusCode).toBe(304);
  expect(await reads()).toBe(before);
  await repo.updateNote(personal, String(host.id), { status: "archived" });
  const archived = await graph(host.id);
  expect(archived.outgoing).toHaveLength(1);
  expect(archived.incoming).toHaveLength(1);
  expect(await citations(host.id)).toEqual({ incoming: archived.incoming, outgoing: archived.outgoing });
  expect((await citations(source.id)).incoming).toMatchObject([{ id: host.id }]);
  await repo.updateNote(personal, String(host.id), { status: "active" });
  expect((await preview("&version=1")).json().text).toBe("Original text");
  expect((await graph(source.id)).graph.edges).toHaveLength(2);
  for (const filter of ["&source=" + team, "&project=" + project, "&personal_folder=" + folder]) {
    expect((await graph(host.id, filter)).graph.edges).toEqual([]);
  }
  expect((await read("graph?depth=4")).statusCode).toBe(422);
  const middle = await repo.createNote(personal, { title: "Second hop", content_json: doc(block(reverse)) });
  await repo.createNote(personal, { title: "Third hop", content_json: doc(block({ ...reverse, noteId: middle.id })) });
  for (const depth of [1, 2, 3]) expect((await graph(source.id, "&depth=" + depth)).graph.nodes).toHaveLength(depth + 1);
  try {
    __setAuthIdentityForTests(origin);
    expect(JSON.stringify(await graph(source.id))).not.toContain("Private journal");
    expect((await preview()).statusCode).toBe(404);
  } finally { __setAuthIdentityForTests(personal); }
  const denied = async () => {
    expect((await preview("", validator)).statusCode).toBe(404);
    expect(await citations(host.id)).toMatchObject({ incoming: [{ id: middle.id }], outgoing: [] });
    expect((await read("graph?citations=only&root=" + source.id)).statusCode).toBe(404);
    expect((await preview("&version=1")).statusCode).toBe(404);
    expect(JSON.stringify(await graph(host.id))).not.toContain("Protected source");
    expect((await graph(source.id)).incoming).toEqual([]);
  };
  for (const table of ["project_members", "space_memberships"]) {
    await db.pool.query(`UPDATE ${table} SET status='revoked' WHERE space_id=$1 AND user_id=$2`, [team, USER]);
    await denied();
    await db.pool.query(`UPDATE ${table} SET status='active' WHERE space_id=$1 AND user_id=$2`, [team, USER]);
    expect((await graph(source.id)).incoming).toHaveLength(1);
  }
  await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
    VALUES($1,$2,'note',$3,'source_item',$4,$5::jsonb,now())`,
  [randomUUID(), team, source.id, randomUUID(), JSON.stringify({ source_connection_ids: [randomUUID()] })]);
  await denied();
  await repo.updateNote(personal, String(host.id), { status: "archived" });
  const lookup = () => repo.myNotes(USER, { lookup: "all_states", starred: [String(host.id)] });
  expect((await lookup()).items[0]?.status).toBe("archived");
  await repo.deleteNote(personal, String(host.id));
  expect((await lookup()).items[0]?.status).toBe("deleted");
});

it.each(["oversight", "summary"])("opens a Project list entry with %s access only in Project detail", async mode => {
  if (!db.available || !app) return;
  const repo = new PgKnowledgeRepository(db.pool);
  const space = randomUUID(), owner = randomUUID(), project = randomUUID();
  await seedSpaceOwnerProject(db.pool, { space, owner, project, spaceType: "team" });
  await db.pool.query(`INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,'admin','active',now(),now())`, [randomUUID(), space, USER]);
  await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,'viewer','active',now(),now())`, [randomUUID(), space, project, USER]);
  const folder = await withTransaction(db.pool, tx => ensureProjectNotesFolder(tx, space, project));
  const note = await repo.createNote({ spaceId: space, userId: owner }, {
    title: "Scoped title", primary_project_id: project, collection_id: folder, plain_text: "Withheld body",
  });
  const id = String(note.id);
  await db.pool.query("UPDATE space_objects SET visibility='selected_users',owner_user_id=$2,summary='Public excerpt' WHERE id=$1", [id, owner]);
  const full = mode === "oversight";
  if (full) await db.pool.query("UPDATE spaces SET oversight_mode='full' WHERE id=$1", [space]);
  else await db.pool.query(`INSERT INTO content_access_grants(id,space_id,resource_type,resource_id,grantee_user_id,access_level,granted_by_user_id,created_at,updated_at)
    VALUES ($1,$2,'space_object',$3,$4,'summary',$5,now(),now())`, [randomUUID(), space, id, USER, owner]);
  const viewer = { spaceId: space, userId: USER };
  const host = await repo.createNote({ spaceId: SPACE, userId: USER }, { title: "Personal host" });
  __setAuthIdentityForTests(viewer);
  const get = (path: string) => app!.inject({ method: "GET", url: "/api/v1/" + path });
  const detail = "knowledge/notes/" + id + "?editor=project";
  try {
    const list = await get(`knowledge/notes?status=active&project_id=${project}&collection_ids=${folder}&include_project_notes=true`);
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items).toMatchObject([{ id, can_read_content: full, excerpt: "Public excerpt" }]);
    const result = await get(detail);
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toMatchObject({ id, current_user_can_edit: false, can_read_content: full,
      excerpt: "Public excerpt", plain_text: full ? "Withheld body" : null });
    if (!full) {
      expect(result.json()).toMatchObject({ content_json: null, content_hash: null });
      expect(result.body + list.body).not.toContain("Withheld body");
    }
    expect((await db.pool.query(`SELECT id FROM content_access_logs WHERE resource_id=$1 AND viewer_user_id=$2
      AND access_type='detail_read'`, [id, USER])).rows).toHaveLength(1);
    // A summary stays the same withheld row for a reader that asked for text only as a fallback.
    if (!full) expect((await get(detail + "&plain_text=fallback")).json()).toEqual(result.json());
    await expect(repo.updateNote(viewer, id, { title: "Forbidden" })).rejects.toMatchObject({ statusCode: 404 });
    expect((await get("me/notes?source=" + space + "&starred=" + id + "&lookup=all_states")).json().items).toEqual([]);
    expect((await get("me/notes/graph?root=" + id)).json()).toMatchObject({
      graph: { nodes: [], edges: [] }, incoming: [], outgoing: [],
    });
    for (const path of ["knowledge/notes/" + id + "?editor=true",
      "me/notes/graph?citations=only&root=" + id,
      `me/notes/preview?host=${host.id}&hostSpace=${SPACE}&spaceId=${space}&noteId=${id}`]) {
      expect((await get(path)).statusCode, path).toBe(404);
    }
    await db.pool.query("UPDATE project_members SET status='revoked' WHERE project_id=$1 AND user_id=$2", [project, USER]);
    expect((await get(detail)).statusCode).toBe(404);
  } finally {
    __setAuthIdentityForTests({ spaceId: SPACE, userId: USER });
  }
});

it("leaves plain_text out only of an editor read that asked and whose document holds the body", async () => {
  if (!db.available || !app) return;
  const repo = new PgKnowledgeRepository(db.pool), me = { spaceId: SPACE, userId: USER };
  const body = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  const note = async (title: string) => String((await repo.createNote(me, { title, content_json: body(title), plain_text: title })).id);
  const read = async (id: string, query = "") => {
    const response = await app!.inject({ method: "GET", url: `/api/v1/knowledge/notes/${id}${query}` });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const id = await note("With a document");
  for (const editor of ["true", "project"]) {
    const { plain_text, ...rest } = await read(id, `?editor=${editor}`);
    expect(plain_text).toBe("With a document");
    // Everything else is the read an earlier client still makes.
    expect(await read(id, `?editor=${editor}&plain_text=fallback`)).toEqual(rest);
  }
  // Without the editor's own read, or with another value, nothing is left out.
  for (const query of ["", "?plain_text=fallback", "?editor=true&plain_text=1"]) {
    expect((await read(id, query)).plain_text, query).toBe("With a document");
  }
  // A body the editor cannot open as a document is still built from its text.
  for (const stored of [null, { type: "doc", content: [] }, { type: "doc" }, { ops: [] }]) {
    await db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [id, stored && JSON.stringify(stored)]);
    expect((await read(id, "?editor=true&plain_text=fallback")).plain_text, JSON.stringify(stored)).toBe("With a document");
  }
});
