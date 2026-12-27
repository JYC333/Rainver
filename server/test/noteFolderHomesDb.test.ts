import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { readNoteTagPage, readNoteTodos } from "../src/modules/knowledge/noteViewReads.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { systemActionsModule } from "../src/modules/systemActions/index.js";
import { resetTables } from "./support/resetTables.js";
import { seedSpaceMember, seedSpaceOwnerProject } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { loadRuntimeConfig } from "./support/runtimeConfig.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename);
let team: string, mine: string, me: string, other: string, project: string, app: ReturnType<typeof buildModuleServer>;
const repo = () => new PgKnowledgeRepository(db.pool);
const as = (userId: string, spaceId: string) => __setAuthIdentityForTests({ userId, spaceId });
const doc = (text = "") => ({ type: "doc", content: [{ type: "paragraph", ...(text && { content: [{ type: "text", text }] }) }] });

/** Runs one Notes operation over the route a person's page uses. */
async function call(id: string, input: object, status = 200) {
  const response = await app.inject({ method: "POST", url: "/api/v1/actions/" + id, payload: input, headers: { "idempotency-key": randomUUID() } });
  expect(response.statusCode, id + response.body).toBe(status);
  const body = response.json();
  return body.data ?? body.error;
}
const folderOf = async (id: string, user = me) => (await repo().myNotesOrganizer(user)).folders.find(row => row.id === id);
const listed = async (filter: Parameters<PgKnowledgeRepository["myNotes"]>[1], user = me) => (await repo().myNotes(user, filter)).items.map(row => row.title);
const title = async (id: string) => (await db.pool.query<{ title: string }>("SELECT title FROM space_objects WHERE id=$1", [id])).rows[0]!.title;
const create = (input: object) => call("knowledge.note.create", { content_json: doc(), ...input }, 201);
const makeFolder = (input: object) => call("knowledge.collection.create", input, 201);

beforeEach(async () => {
  await resetTables(db.pool, ["spaces", "users"], { cascade: true });
  [team, mine, me, other, project] = Array.from({ length: 5 }, () => randomUUID()) as [string, string, string, string, string];
  await seedSpaceOwnerProject(db.pool, { space: team, owner: me, project, spaceType: "team" });
  await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Mine','personal',now(),now())", [mine]);
  await db.pool.query("INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())", [randomUUID(), mine, me]);
  await db.pool.query(`INSERT INTO note_collections(id,space_id,name,system_role,sort_order,is_system,is_hidden,created_at,updated_at)
    SELECT gen_random_uuid()::text,id,'Inbox','inbox',0,true,false,now(),now() FROM spaces`);
  await seedSpaceMember(db.pool, { space: team, user: other });
  await db.pool.query(`INSERT INTO project_members(id,space_id,project_id,user_id,role,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,'member','active',now(),now())`, [randomUUID(), team, project, other]);
  app = buildModuleServer(loadRuntimeConfig({ SERVER_DATABASE_URL: db.connectionUri }), [knowledgeModule, systemActionsModule]);
  as(me, mine);
});
afterEach(async () => { __setAuthIdentityForTests(null); await app?.close(); });

it("opens a folder with a home that is not one of its notes, and that a search finds", async () => {
  const folder = await makeFolder({ name: "Travel" });
  const home = await create({ title: "Travel", folder_home: true, collection_id: folder.id, content_json: doc("Where to go #plans") });
  await create({ title: "Lisbon", collection_id: folder.id });
  expect((await folderOf(folder.id))?.home_note_id).toBe(home.id);
  expect(await listed({ personal_folder: folder.id })).toEqual(["Lisbon"]);
  expect(await listed({ personal_folder: folder.id, subfolders: "true" })).toEqual(["Lisbon"]);
  expect(await listed({ personal_folder: folder.id, subfolders: "true", q: "Where to go" })).toEqual(["Travel"]);
  expect(new Set(await listed({}))).toEqual(new Set(["Lisbon", "Travel"]));
  // One home each.
  expect(await call("knowledge.note.create", { title: "Second", folder_home: true, collection_id: folder.id, content_json: doc() }, 409))
    .toMatchObject({ metadata: { code: "folder_home_exists" } });
  await call("knowledge.note.create", { title: "Nowhere", folder_home: true, content_json: doc() }, 422);
  // In the trash it is no home, and it is one again when it comes back.
  await call("knowledge.note.update", { note_id: home.id, changes: { status: "deleted" } });
  expect((await folderOf(folder.id))?.home_note_id).toBeUndefined();
  // Nor does it follow the folder's name meanwhile.
  await call("knowledge.collection.update", { collection_id: folder.id, changes: { name: "Trips" } });
  expect(await title(home.id)).toBe("Travel");
  await call("knowledge.note.update", { note_id: home.id, changes: { status: "active" } });
  expect((await folderOf(folder.id))?.home_note_id).toBe(home.id);
});

it("keeps the name of a folder and its home the same, whichever is renamed", async () => {
  const folder = await makeFolder({ name: "Travel" });
  const home = await create({ title: "Travel", folder_home: true, collection_id: folder.id });
  await call("knowledge.collection.update", { collection_id: folder.id, changes: { name: "Trips" } });
  expect(await title(home.id)).toBe("Trips");
  await call("knowledge.note.update", { note_id: home.id, changes: { title: "Journeys" } });
  expect((await folderOf(folder.id))?.name).toBe("Journeys");
  // A folder outlives its home, and the home its folder.
  await call("knowledge.collection.delete", { collection_id: folder.id });
  expect(await title(home.id)).toBe("Journeys");
  expect((await repo().myNotes(me, {})).items.map(row => row.id)).toEqual([home.id]);
  await call("knowledge.note.update", { note_id: home.id, changes: { title: "Alone" } });
});

it("turns a note into a folder with the note as its home, and takes that back with what came in", async () => {
  const parent = await makeFolder({ name: "Work" });
  const note = await create({ title: "Plan", collection_id: parent.id, content_json: doc("Kept") });
  const folder = await makeFolder({ name: "Plan", parent_id: parent.id, home_note_id: note.id });
  expect(await folderOf(folder.id)).toMatchObject({ parent_id: parent.id, home_note_id: note.id });
  expect(await listed({ personal_folder: parent.id })).toEqual([]);
  expect(await call("knowledge.collection.create", { name: "Again", parent_id: parent.id, home_note_id: note.id }, 409)).toMatchObject({ metadata: { code: "note_is_folder" } });
  const child = await create({ title: "Step", collection_id: folder.id });
  // One the person placed there only for themselves.
  const placed = await create({ title: "Placed" });
  await app.inject({ method: "PATCH", url: "/api/v1/me/notes/organizer", headers: { "idempotency-key": randomUUID() },
    payload: { kind: "place", folder: folder.id, note: { id: placed.id, space_id: mine } } });
  // Once taken out of the folder above, which does not hide them when they come back there.
  for (const id of [placed.id, child.id]) await app.inject({ method: "PATCH", url: "/api/v1/me/notes/organizer", headers: { "idempotency-key": randomUUID() },
    payload: { kind: "remove", folder: parent.id, note: { id, space_id: mine } } });
  expect(new Set(await listed({ personal_folder: folder.id }))).toEqual(new Set(["Step", "Placed"]));
  expect((await repo().myFolderCounts(me, { personal_folder: parent.id })).counts).toEqual({ [folder.id]: 2 });
  expect((await repo().myNotes(me, { personal_folder: parent.id, subfolders: "true" })).items.map(row => row.folder_id)).toEqual([folder.id, folder.id]);
  await call("knowledge.collection.delete", { collection_id: folder.id, keep_notes: true });
  expect(new Set(await listed({ personal_folder: parent.id }))).toEqual(new Set(["Plan", "Step", "Placed"]));
  expect((await repo().getNote({ userId: me, spaceId: mine }, note.id))).toMatchObject({ version: 1, title: "Plan" });
  expect(child.id).toBeTruthy();
  // From the top it goes to the Inbox rather than nowhere.
  const top = await makeFolder({ name: "Loose", home_note_id: placed.id });
  await call("knowledge.collection.delete", { collection_id: top.id, keep_notes: true });
  const { inbox } = await repo().myNotesOrganizer(me);
  expect(await listed({ folder: inbox!.id })).toEqual(["Placed"]);
});

it("shares a Project's home with its members, and shows no one a home they cannot read", async () => {
  as(me, team);
  const home = await create({ title: "Thesis", primary_project_id: project, visibility: "space_shared", folder_home: true });
  const root = (await repo().myNotesOrganizer(me)).folders.find(row => row.project_id === project)!;
  expect(root.home_note_id).toBe(home.id);
  expect((await folderOf(root.id, other))?.home_note_id).toBe(home.id);
  // The Project keeps its own name.
  await call("knowledge.note.update", { note_id: home.id, changes: { title: "About" } });
  expect((await folderOf(root.id))?.name).toBe(root.name);

  const draft = await create({ title: "Draft", collection_id: root.id, visibility: "private" });
  await call("knowledge.collection.create", { name: "Elsewhere", home_note_id: draft.id }, 422);
  const chapter = await makeFolder({ name: "Draft", parent_id: root.id, home_note_id: draft.id });
  expect((await folderOf(chapter.id))?.home_note_id).toBe(draft.id);
  expect((await folderOf(chapter.id, other))?.home_note_id).toBeUndefined();
  // Oversight of the Space does not reach into a person's own pages.
  await db.pool.query("UPDATE spaces SET oversight_mode='full' WHERE id=$1", [team]);
  await db.pool.query("UPDATE space_memberships SET role='admin' WHERE space_id=$1 AND user_id=$2", [team, other]);
  expect((await folderOf(chapter.id, other))?.home_note_id).toBeUndefined();
  await db.pool.query("UPDATE spaces SET oversight_mode='none' WHERE id=$1", [team]);
  await db.pool.query("UPDATE space_memberships SET role='member' WHERE space_id=$1 AND user_id=$2", [team, other]);
  as(other, team);
  await call("knowledge.note.create", { title: "Mine", collection_id: chapter.id, visibility: "space_shared", folder_home: true, content_json: doc() }, 409);
  // Another member renames the folder: a private note they cannot edit keeps its title.
  await call("knowledge.collection.update", { collection_id: chapter.id, changes: { name: "Chapter 1" } });
  expect(await title(draft.id)).toBe("Draft");
  await call("knowledge.collection.create", { name: "Taken", parent_id: root.id, home_note_id: draft.id }, 404);
});

it("lists one level, counts what is below, and keeps tags and to-dos to the focused place", async () => {
  as(me, team);
  await create({ title: "At the top", primary_project_id: project, visibility: "private" });
  const root = (await repo().myNotesOrganizer(me)).folders.find(row => row.project_id === project)!;
  const a = await makeFolder({ name: "A", parent_id: root.id }), b = await makeFolder({ name: "B", parent_id: a.id }), c = await makeFolder({ name: "C", parent_id: root.id });
  const task = { type: "doc", content: [{ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "Do it #deep" }] }] }] }] };
  await create({ title: "In A", collection_id: a.id, visibility: "private" });
  await create({ title: "In B", collection_id: b.id, visibility: "private", content_json: task });
  await create({ title: "In C", collection_id: c.id, visibility: "private", content_json: doc("Out #shallow") });
  expect(await listed({ project })).toEqual(["At the top"]);
  expect(await listed({ folder: a.id })).toEqual(["In A"]);
  expect(new Set(await listed({ folder: a.id, subfolders: "true" }))).toEqual(new Set(["In A", "In B"]));
  expect(new Set(await listed({ project, subfolders: "true" }))).toEqual(new Set(["At the top", "In A", "In B", "In C"]));
  expect((await repo().myFolderCounts(me, { project })).counts).toEqual({ [a.id]: 2, [c.id]: 1 });
  expect((await repo().myFolderCounts(me, { folder: a.id })).counts).toEqual({ [b.id]: 1 });
  // The home of one folder counts as an ordinary note of another it is filed in.
  const both = await create({ title: "A", collection_id: a.id, visibility: "private", folder_home: true });
  await call("knowledge.note.placement.add", { note_id: both.id, collection_id: c.id }, 201);
  expect((await repo().myFolderCounts(me, { project })).counts).toEqual({ [a.id]: 2, [c.id]: 2 });
  // Nothing of others is counted or listed.
  expect((await repo().myFolderCounts(other, { project })).counts).toEqual({ [a.id]: 0, [c.id]: 0 });
  expect((await readNoteTagPage(db.pool, me, null, "", "")).items).toEqual(["deep", "shallow"]);
  expect((await readNoteTagPage(db.pool, me, null, "", "", { folder: a.id })).items).toEqual(["deep"]);
  const todos = (within: object) => readNoteTodos(db.pool, { userId: me }, null, { offset: 0, today: "2026-12-27", within } as never);
  expect((await todos({ folder: a.id })).items).toHaveLength(1);
  expect((await todos({ folder: c.id })).items).toHaveLength(0);
  const response = await app.inject({ method: "GET", url: `/api/v1/me/notes/folder-counts?folder=${a.id}` });
  expect(response.json()).toEqual({ counts: { [b.id]: 1 } });
  expect((await app.inject({ method: "GET", url: `/api/v1/me/notes/folder-counts?folder=${a.id}&project=${project}` })).statusCode).toBe(422);
});
