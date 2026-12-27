import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { READING_EXCERPT_LIMIT, type FileReceipt, type FileTarget } from "@rainver/protocol";
import { __resetContentPolicyGuardsForTests } from "../src/modules/access/contentPolicyGuards.js";
import { __setContentCreationContextResolverForTests } from "../src/modules/access/creationContext.js";
import { registerProjectDocumentFiles } from "../src/modules/artifacts/documentFiles.js";
import { artifactsModule } from "../src/modules/artifacts/index.js";
import { __setArtifactIdentityForTests } from "../src/modules/artifacts/routes.js";
import { __resetVersionDependentsForTests } from "../src/modules/files/purge.js";
import { fileUseSites } from "../src/modules/files/useSites.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { withNoteWrites } from "../src/modules/knowledge/noteWriter.js";
import { knowledgeRetrievalRegistry } from "../src/modules/knowledge/retrievalAdapter.js";
import { readerModule } from "../src/modules/reader/routeModule.js";
import { RetrievalSearchService } from "../src/modules/retrieval/searchService.js";
import { withTransaction } from "../src/db/tx.js";
import { lockSourceRetrievalReleaseBatch } from "../src/modules/sources/retrievalReleaseLocks.js";
import { registerSourceItemFiles } from "../src/modules/sources/originalFiles.js";
import { readAccount } from "../src/modules/systemActions/moduleReads.js";
import { seedSpaceMember } from "./support/domainSeeds.js";
import { rollBackAndRelease, startInLockOrder, startRacing, waitForBlockedBy } from "./support/lockWait.js";
import { createFileWorld, makeOwnerAdmin, pdf, type FileWorld } from "./support/fileWorld.js";
import { seedSourceConnection } from "./support/sourceConnectionSeed.js";
import { annotating, areaAnchor, joinProject, textAnchor } from "./support/pdfAnnotations.js";
import { useTestDatabase } from "./support/testDatabase.js";

/** What a person marked by document, and references to it in a Note that other people read. */
const database = useTestDatabase(import.meta.filename, { max: 10 });
let world: FileWorld;
const { call, mark, change, policy } = annotating(() => world);

const QUOTE = "zebrafish quotation";
const rows = async (sql: string, params: unknown[] = []) => (await database.pool.query(sql, params)).rows;
const shared = (): FileTarget => ({ kind: "reading", project_id: world.project, visibility: "space_shared" });
const again = (file: FileReceipt, name: string) => world.add(pdf(name), { name, target: shared(), resolution: { kind: "new_version", use: file.use } });
const documents = async (query = "") => (await call("GET", `/reading-notes${query}`)).body;
const marksOf = async (of: { document_type: string; document_id: string }, more = "") =>
  (await call("GET", `/reading-notes/annotations?document_type=${of.document_type}&document_id=${of.document_id}${more}`)).body;
/** An annotation of the text of a Source item. */
async function markText(itemId: string, quote = "text words", { user = world.owner, visibility = "private", start = 5, type = "source_item" } = {}): Promise<string> {
  const id = randomUUID();
  await rows(
    `INSERT INTO reader_annotations (id, space_id, project_id, document_type, document_id, annotation_type, quote_text, anchor_json, color, visibility, access_level, status, anchor_state,
                                     created_by_user_id, owner_user_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'highlight', $6, $7, 'yellow', $8, 'full', 'active', 'verified', $9, $9, now(), now())`,
    [id, world.space, world.project, type, itemId, quote, JSON.stringify({ quote_text: quote, text_range: { start, end: start + quote.length, unit: "utf16" } }), visibility, user]);
  return id;
}
const add = async (annotation: string) => {
  const added = await call("POST", `/annotations/${annotation}/note`, {});
  if (added.status !== 200) throw new Error(JSON.stringify(added));
  return added.body.data as { id: string; note_space_id: string };
};
const excerpts = async (note: string) => (await call("GET", `/notes/${note}/excerpts`)).body?.items;
const body = async (note: string) => (await rows("SELECT content_json, plain_text FROM notes WHERE object_id = $1", [note]))[0];
const sharing = (excerpt: string, on: boolean) => call("PUT", `/note-excerpts/${excerpt}/sharing`, { shared: on });
const convert = (excerpt: string) => call("POST", `/note-excerpts/${excerpt}/convert`, {});
/** Everybody in the Space reads the Note; the PDF stays the Project's. */
const shareNote = (note: string, access = "full") => rows("UPDATE space_objects SET visibility = 'space_shared', access_level = $2 WHERE id = $1", [note, access]);

beforeAll(() => { registerSourceItemFiles(); registerProjectDocumentFiles(); });
afterAll(() => { fileUseSites.__resetForTests(); __resetContentPolicyGuardsForTests(); __resetVersionDependentsForTests(); });
beforeEach(async () => {
  if (!database.available) return;
  world = await createFileWorld(database, { modules: [artifactsModule, readerModule, knowledgeModule] });
  await makeOwnerAdmin(world);
  __setArtifactIdentityForTests({ spaceId: world.space, userId: world.owner });
  // A Note where the other person is too. Where a new one goes otherwise is the document note's own test.
  __setContentCreationContextResolverForTests(async () => ({ spaceId: world.space, projectId: null, visibility: "private" }));
});
afterEach(async () => {
  __setArtifactIdentityForTests(null);
  __setContentCreationContextResolverForTests(null);
  if (database.available) await world.close();
});

describe("what a person marked", () => {
  it("is gathered by document: every version of a file and the text of its item", async () => {
    const first = await world.add(pdf("one"), { target: shared() });
    const early = await mark(first.version_id, textAnchor("an early place", { page: 4 }));
    const second = await again(first, "two");
    const late = await mark(second.version_id, textAnchor(QUOTE, { page: 1 }), { color: "green", comment: { body: "a thought" } });
    const area = await mark(second.version_id, areaAnchor(1, 100));
    const inText = await markText(first.use.id, "later words", { start: 90 }), alsoInText = await markText(first.use.id, "first words", { start: 3 });
    const { items, next_cursor } = await documents();
    expect(next_cursor).toBeNull();
    expect(items).toEqual([{
      document_type: "file_version", document_id: second.version_id, title: expect.any(String), open_path: expect.stringContaining("/library/items/"), is_pdf: true,
      annotation_count: 5, comment_count: 1, last_activity_at: expect.any(String), note: null,
    }]);
    // Named by the version, by the older one or by the item, it is one document.
    const listed = await marksOf(items[0]);
    for (const [document_type, document_id] of [["file_version", first.version_id], ["source_item", first.use.id]] as const) {
      expect(await marksOf({ document_type, document_id })).toEqual(listed);
    }
    const ids = listed.items.map((each: any) => each.id);
    expect([...ids.slice(0, 2)].sort()).toEqual([late, area].sort());
    expect(ids.slice(2)).toEqual([early, alsoInText, inText]);
    const found = listed.items.find((each: any) => each.id === late);
    expect(found).toMatchObject({ quote: QUOTE, color: "green", page_index: 1, page_label: "2", earlier_version: null, comments: { count: 1, first: "a thought" }, is_mine: true, shared: false });
    expect(found.open_path).toContain(`annotation=${late}`);
    expect(listed.items[2]).toMatchObject({ earlier_version: 1, page_index: 4 });
    expect(listed.items[3]).toMatchObject({ page_index: null, open_path: `/library/items/${first.use.id}?view=text&annotation=${alsoInText}` });
    // The same list, page by page.
    const paged: string[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: any = await marksOf(items[0], `&limit=2${cursor && `&cursor=${cursor}`}`);
      paged.push(...page.items.map((each: any) => each.id)); cursor = page.next_cursor;
    }
    expect(paged).toEqual(ids);
  });

  it("shows only one's own and what is shared in a Project one reads, on documents one can read", async () => {
    const { version_id: version, use } = await world.add(pdf("team"), { target: shared() });
    const mine = await mark(version, textAnchor("mine alone")), ours = await mark(version, textAnchor("for all of us", { start: 60 }));
    expect((await policy(ours, "space_shared", world.project)).status).toBe(200);
    // Shared with the whole Space, outside every Project.
    const everywhere = await markText(use.id, "for the Space", { visibility: "space_shared" });
    await rows("UPDATE reader_annotations SET project_id = NULL WHERE id = $1", [everywhere]);
    world.as(world.member);
    expect(await documents()).toEqual({ items: [], next_cursor: null });
    expect(await marksOf({ document_type: "file_version", document_id: version })).toEqual({ items: [], next_cursor: null });
    await joinProject(world, world.member);
    expect((await documents()).items).toMatchObject([{ annotation_count: 1 }]);
    expect((await marksOf({ document_type: "file_version", document_id: version })).items).toMatchObject([{ id: ours, is_mine: false, shared: true }]);
    // Their own mark stays theirs, and is not listed while the document is closed to them.
    const theirs = await mark(version, textAnchor("theirs", { start: 90 }));
    expect((await documents()).items[0].annotation_count).toBe(2);
    await rows("UPDATE source_items SET visibility = 'private' WHERE id = $1", [use.id]);
    expect(await documents()).toEqual({ items: [], next_cursor: null });
    world.as(world.owner);
    const seen = (await marksOf({ document_type: "file_version", document_id: version })).items.map((each: any) => each.id);
    expect(seen).toContain(mine); expect(seen).toContain(everywhere); expect(seen).toContain(ours);
    // Not even the owner of the Space, who sees all pages, is told of a private mark.
    expect(seen).not.toContain(theirs);
    // One that is gone is gone here too.
    await call("DELETE", `/annotations/${mine}`);
    expect((await marksOf({ document_type: "file_version", document_id: version })).items.map((each: any) => each.id)).not.toContain(mine);
  });

  it("comes in pages, last annotated first, and goes on past a document that is closed", async () => {
    const files = [];
    for (const name of ["a", "b", "c", "d"]) { const file = await world.add(pdf(name), { name: `${name}.pdf`, target: shared() }); files.push(file); await mark(file.version_id); }
    await rows("UPDATE source_items SET deleted_at = now() WHERE id = $1", [files[2]!.use.id]);
    const pages: string[][] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: any = await documents(`?limit=2${cursor && `&cursor=${cursor}`}`);
      pages.push(page.items.map((each: any) => each.document_id)); cursor = page.next_cursor;
    }
    expect(pages).toEqual([[files[3]!.version_id], [files[1]!.version_id, files[0]!.version_id]]);
    // A place tells nothing of the document it stands on, which may be one that was left out, and holds for one person's list alone.
    const { next_cursor } = await documents("?limit=2") as { next_cursor: string }, plain = Buffer.from(next_cursor, "base64url").toString("latin1");
    for (const told of ["file:", "source_item", String(new Date().getFullYear())]) expect(plain).not.toContain(told);
    world.as(world.member);
    expect((await call("GET", `/reading-notes?cursor=${next_cursor}`)).status).toBe(422);
    world.as(world.owner);
    for (const query of ["?limit=0", "?limit=51", "?cursor=nonsense", "?limit=2&limit=3"]) expect((await call("GET", `/reading-notes${query}`)).status, query).toBe(422);
    for (const query of ["", "?document_type=file&document_id=x", "?document_type=source_item"]) expect((await call("GET", `/reading-notes/annotations${query}`)).status, query).toBe(422);
  });
});

describe("a document with a note", () => {
  const writeNote = async (type: string, id: string) => {
    const { data } = (await call("POST", `/documents/${type}/${id}/note`, {})).body;
    return { id: data.id as string, space_id: data.note_space_id as string };
  };

  it("is listed without any annotation, as its newest version, until the note is gone", async () => {
    const first = await world.add(pdf("noted"), { target: shared() });
    const { id, space_id } = await writeNote("file_version", first.version_id);
    const alone = { annotation_count: 0, comment_count: 0, note: { id, space_id }, is_pdf: true, open_path: expect.stringContaining("/library/items/") };
    expect((await documents()).items).toEqual([{ ...alone, document_type: "file_version", document_id: first.version_id, title: expect.any(String), last_activity_at: expect.any(String) }]);
    const second = await again(first, "noted again");
    expect((await documents()).items).toMatchObject([{ ...alone, document_id: second.version_id }]);
    expect(await marksOf({ document_type: "file_version", document_id: second.version_id })).toEqual({ items: [], next_cursor: null });
    // Once something is marked it is named by what is marked, and stays one document.
    const early = await mark(first.version_id);
    expect((await documents()).items).toMatchObject([{ annotation_count: 1, document_id: first.version_id, note: { id } }]);
    await call("DELETE", `/annotations/${early}`);
    expect((await documents()).items).toMatchObject([{ ...alone, document_id: second.version_id }]);
    // It is one person's own.
    await joinProject(world, world.member); world.as(world.member);
    expect((await documents()).items).toEqual([]);
    world.as(world.owner);
    for (const [closed, open] of [["deleted_at = now()", "deleted_at = NULL"], [`owner_user_id = '${world.member}'`, `owner_user_id = '${world.owner}'`]] as const) {
      await rows(`UPDATE space_objects SET ${closed} WHERE id = $1`, [id]);
      expect((await documents()).items, closed).toEqual([]);
      await rows(`UPDATE space_objects SET ${open} WHERE id = $1`, [id]);
    }
    expect((await documents()).items).toHaveLength(1);
    // The note is in Notes still, but the document it is about cannot be opened.
    await rows("UPDATE source_items SET deleted_at = now() WHERE id = $1", [first.use.id]);
    expect((await documents()).items).toEqual([]);
  });

  it("is found at every place its file has, or as the text it is", async () => {
    const place = { kind: "project_document" as const, project_id: world.project }, file = await world.add(pdf("in a Project"), { target: place });
    const ofFile = await writeNote("file_version", file.version_id);
    expect((await documents()).items).toMatchObject([{ document_type: "file_version", document_id: file.version_id, is_pdf: true, note: ofFile }]);
    const article = randomUUID();
    await rows(
      `INSERT INTO source_items (id, space_id, owner_user_id, visibility, item_type, title, first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', 'external_url', 'An article', now(), now(), 'metadata_only', 'metadata_only', now(), now())`, [article, world.space, world.owner]);
    const ofText = await writeNote("source_item", article);
    expect((await documents()).items[0]).toMatchObject({ document_type: "source_item", document_id: article, title: "An article", is_pdf: false, note: ofText });
    // Of a file whose content is gone nothing is left to open.
    await rows("UPDATE file_versions SET purged_at = now(), blob_id = NULL WHERE file_id = $1", [file.file_id]);
    expect((await documents()).items).toMatchObject([{ document_id: article }]);
  });

  it("takes its turn among the others by the last thing marked or written", async () => {
    const files: Record<string, FileReceipt> = {};
    for (const name of ["a", "b", "c", "d"]) files[name] = await world.add(pdf(name), { name: `${name}.pdf`, target: shared() });
    const notes = { a: await writeNote("file_version", files.a!.version_id), c: await writeNote("file_version", files.c!.version_id) };
    for (const name of ["a", "b", "d"]) await mark(files[name]!.version_id);
    const at = (minute: number) => `2026-12-01T10:${minute}:00Z`;
    const marks = [["a", 10], ["b", 20], ["d", 40]] as const, written = [[notes.a.id, 50], [notes.c.id, 30]] as const;
    for (const [name, minute] of marks) await rows("UPDATE reader_annotations SET created_at = $2 WHERE document_id = $1", [files[name]!.version_id, at(minute)]);
    for (const [note, minute] of written) await rows("UPDATE space_objects SET updated_at = $2 WHERE id = $1", [note, at(minute)]);
    const order = ["a", "d", "c", "b"].map((name) => files[name]!.version_id);
    const { items } = await documents();
    expect(items.map((each: any) => each.document_id)).toEqual(order);
    expect(items.map((each: any) => Date.parse(each.last_activity_at))).toEqual([50, 40, 30, 20].map((minute) => Date.parse(at(minute))));
    const paged: string[] = [];
    for (let cursor: string | null = ""; cursor !== null;) {
      const page: any = await documents(`?limit=1${cursor && `&cursor=${cursor}`}`);
      paged.push(...page.items.map((each: any) => each.document_id)); cursor = page.next_cursor;
    }
    expect(paged).toEqual(order);
  });
});

describe("the documents that are one", () => {
  /** Another item, the owner's alone, that shows the same file. */
  async function secondPlace(version: string): Promise<string> {
    const id = randomUUID();
    await rows(
      `INSERT INTO source_items (id, space_id, owner_user_id, visibility, item_type, title, first_seen_at, last_seen_at, content_state, retention_policy, created_at, updated_at)
       VALUES ($1, $2, $3, 'private', 'file', 'secret', now(), now(), 'snapshot_saved', 'full_snapshot', now(), now())`, [id, world.space, world.owner]);
    await rows(`INSERT INTO file_uses (id, space_id, file_id, use_kind, source_item_id, first_ordinal, added_by_user_id, created_at)
      SELECT $1, space_id, file_id, 'source_item', $2, 1, $3, now() FROM file_versions WHERE id = $4`, [randomUUID(), id, world.owner, version]);
    return id;
  }

  it("are not told to who cannot read the one they name", async () => {
    // The version is in a second place that is the owner's alone, and marked there as text.
    const file = await world.add(pdf("two places"), { target: shared() });
    await mark(file.version_id, textAnchor("for all of us"));
    await rows("UPDATE reader_annotations SET visibility = 'space_shared', project_id = $1", [world.project]);
    const hidden = await secondPlace(file.version_id);
    const of = { document_type: "source_item", document_id: hidden };
    expect((await marksOf(of)).items).toHaveLength(1);
    await joinProject(world, world.member);
    world.as(world.member);
    expect((await marksOf({ document_type: "file_version", document_id: file.version_id })).items).toHaveLength(1);
    expect(await marksOf(of)).toEqual({ items: [], next_cursor: null });
  });

  it("stay one, with their note, when the file is taken away from the item", async () => {
    const file = await world.add(pdf("taken away"), { target: shared() });
    // The PDF stays readable among the documents of the Project.
    expect((await world.act("file.add", { file_id: file.file_id, target: { kind: "project_document", project_id: world.project } })).status).toBe(200);
    const note = await add(await mark(file.version_id)), inText = await markText(file.use.id, "of the text");
    await rows("UPDATE file_uses SET removed_at = now() WHERE source_item_id = $1", [file.use.id]);
    expect((await documents()).items).toMatchObject([{ document_type: "file_version", document_id: file.version_id, annotation_count: 2, note: { id: note.id } }]);
    expect((await marksOf({ document_type: "source_item", document_id: file.use.id })).items).toHaveLength(2);
    expect((await add(inText)).id).toBe(note.id);
  });

  it("are listed whatever number an anchor of an older shape gives as its start", async () => {
    const { use } = await world.add(pdf("numbers"), { target: shared() });
    const ids = [await markText(use.id, "a", { start: -9_000_000_000 }), await markText(use.id, "b", { start: 4 }), await markText(use.id, "c", { start: 9_000_000_000 })];
    expect((await marksOf({ document_type: "source_item", document_id: use.id })).items.map((each: any) => each.id)).toEqual(ids);
  });

  it("name their note only while the person can open it, and never another in its place", async () => {
    const file = await world.add(pdf("one note"), { target: shared() });
    const note = await add(await mark(file.version_id)), named = async () => (await documents()).items[0].note;
    const other = await withNoteWrites(database.pool, (scope) => scope.create({ spaceId: world.space, actor: { userId: world.owner }, title: "Another", visibility: "private", plainText: "", doc: { type: "doc", content: [] } }));
    await rows("UPDATE reader_document_notes SET note_id = $1 WHERE document_type = 'source_item'", [other.id]);
    expect(await named()).toEqual({ id: note.id, space_id: world.space });
    await rows("UPDATE space_objects SET owner_user_id = $2, visibility = 'private' WHERE id = $1", [note.id, world.member]);
    expect(await named()).toBeNull();
    expect((await call("GET", `/documents/file_version/${file.version_id}/note`)).status).toBe(409);
    await rows("UPDATE space_objects SET owner_user_id = $2, deleted_at = now() WHERE id = $1", [note.id, world.owner]);
    expect(await named()).toBeNull();
  });
});

describe("a reference in a Note", () => {
  it("creates the one note of the document, whose body holds an id and nothing else", async () => {
    const file = await world.add(pdf("ref"), { target: shared() });
    const first = await mark(file.version_id, textAnchor(QUOTE, { page: 2 })), second = await markText(file.use.id, "words of the text");
    const note = await add(first);
    expect((await add(second)).id).toBe(note.id);
    expect((await add(first)).id).toBe(note.id);
    const stored = await rows("SELECT * FROM reader_note_excerpts ORDER BY created_at, id");
    expect(stored).toMatchObject([
      { annotation_id: first, document_type: "file_version", document_id: file.version_id, quote_text: QUOTE, page_index: 2, page_label: "3", shared: false, plain: false, created_by_user_id: world.owner },
      { annotation_id: second, document_type: "source_item", document_id: file.use.id, quote_text: "words of the text", page_index: null },
    ]);
    const { content_json, plain_text } = await body(note.id);
    expect(content_json.content).toEqual([...stored.map((row) => ({ type: "readingExcerpt", attrs: { excerptId: row.id, blockId: expect.any(String) } })), { type: "paragraph", attrs: { blockId: expect.any(String) } }]);
    expect(plain_text).toBe("");
    expect((await documents()).items).toMatchObject([{ note: { id: note.id, space_id: world.space } }]);
    // A snapshot of the item is the same document.
    const snapshot = (await rows("SELECT id FROM source_snapshots WHERE source_item_id = $1 LIMIT 1", [file.use.id]))[0].id;
    expect((await call("GET", `/documents/source_snapshot/${snapshot}/note`)).body.note.id).toBe(note.id);
    const listed = await excerpts(note.id);
    expect(listed).toMatchObject([
      { id: stored[0].id, hidden: false, quote_text: QUOTE, page_index: 2, page_label: "3", source_title: expect.any(String), shared: false, plain: false, can_share: true },
      { id: stored[1].id, hidden: false, quote_text: "words of the text", can_share: true },
    ]);
    expect(listed[0].open_path).toMatch(new RegExp(`^/spaces/${world.space}/library/items/.*annotation=${first}$`));
    // Taken out of the note, it can be added again.
    await withNoteWrites(database.pool, (scope) => scope.write({ spaceId: world.space, noteId: note.id, source: "user_edit", userId: world.owner, content: { kind: "doc", doc: { type: "doc", content: [] } } }));
    await add(first);
    expect((await body(note.id)).content_json.content).toHaveLength(2);
  });

  it("is made by the server, of an annotation the writer can read now", async () => {
    const { version_id: version } = await world.add(pdf("check"), { target: shared() });
    const secret = await mark(version, textAnchor(QUOTE));
    for (const extra of [{ quote_text: "other words" }, { source_title: "x" }, { shared: true }]) expect((await call("POST", `/annotations/${secret}/note`, extra)).status).toBe(422);
    await joinProject(world, world.member);
    world.as(world.member);
    expect((await call("POST", `/annotations/${secret}/note`, {})).status).toBe(404);
    world.as(world.owner);
    expect((await policy(secret, "space_shared", world.project)).status).toBe(200);
    world.as(world.member);
    const theirs = await add(secret);
    // Somebody who may read but not manage the PDF cannot let others see its words.
    const [excerpt] = await excerpts(theirs.id);
    expect(excerpt).toMatchObject({ hidden: false, quote_text: QUOTE, can_share: false });
    expect(await sharing(excerpt.id, true)).toMatchObject({ status: 422, code: "excerpt_sharing_not_allowed" });
    expect((await sharing(excerpt.id, false)).status).toBe(200);
    // A body that claims a quote keeps the id alone, and one with a foreign id stands for nothing.
    const mine = await withNoteWrites(database.pool, (scope) => scope.create({
      spaceId: world.space, actor: { userId: world.member }, title: "Copy", visibility: "private", plainText: `plain ${QUOTE}`,
      doc: { type: "doc", content: [{ type: "readingExcerpt", attrs: { excerptId: excerpt.id, quote: QUOTE, title: "T" }, content: [{ type: "text", text: QUOTE }] }] },
    }));
    expect(JSON.stringify(await body(mine.id))).not.toContain("zebrafish");
    expect(await excerpts(mine.id)).toEqual([]);
    // Nobody finds a reference of a Note they cannot write.
    world.as(world.owner);
    expect([(await excerpts(theirs.id)), (await sharing(excerpt.id, true)).status, (await convert(excerpt.id)).status]).toEqual([undefined, 404, 404]);
  });

  it("outlives its annotation, the access of who made it, and the file", async () => {
    const { version_id: version, use } = await world.add(pdf("outlive"), { target: shared() });
    const id = await mark(version, textAnchor(QUOTE)), note = await add(id);
    await change(id, { color: "red", expected_revision: 0 });
    expect((await call("DELETE", `/annotations/${id}`)).status).toBe(200);
    expect(await excerpts(note.id)).toMatchObject([{ quote_text: QUOTE, color: "yellow", hidden: false }]);
    expect((await call("POST", `/annotations/${id}/note`, {})).status).toBe(404);
    await rows("UPDATE source_items SET deleted_at = now() WHERE id = $1", [use.id]);
    const [left] = await excerpts(note.id);
    expect(left).toMatchObject({ quote_text: QUOTE, open_path: null, can_share: false });
    expect(await sharing(left.id, true)).toMatchObject({ status: 422 });
    await rows("DELETE FROM space_objects WHERE id = $1", [note.id]);
    expect(await rows("SELECT id FROM reader_note_excerpts")).toEqual([]);
  });
});

describe("a Note with references that somebody reads who cannot read the original", () => {
  let note: string, excerpt: string, version: string, other: string, item: string;
  beforeEach(async () => {
    if (!database.available) return;
    const file = await world.add(pdf("shared note"), { name: "secret-title.pdf", target: shared() });
    version = file.version_id; item = file.use.id;
    const id = await mark(version, textAnchor(QUOTE, { page: 6 }));
    other = await mark(version, textAnchor("another place", { start: 200 }));
    note = (await add(id)).id;
    excerpt = (await excerpts(note))[0].id;
    const { content_json } = await body(note);
    await withNoteWrites(database.pool, (scope) => scope.write({
      spaceId: world.space, noteId: note, source: "user_edit", userId: world.owner,
      content: { kind: "doc", doc: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "platypus thoughts of my own" }] }, ...content_json.content] }, plainText: `platypus ${QUOTE}` },
    }));
    await shareNote(note);
  });
  const get = (path: string) => call("GET", `/api/v1/knowledge/notes/${note}${path}`);
  /** Everything that a reader of the Note is given of it, as one text. */
  const delivered = async (userId: string) => {
    const block = (await body(note)).content_json.content.find((each: any) => each.type === "readingExcerpt").attrs.blockId;
    const answers = [await get(""), await get("/revisions"), await get(`/block-reference?block_id=${block}`)];
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 404]);
    // The index is what search, snippets, digests and an Agent's context are made of.
    const index = [...await rows("SELECT * FROM retrieval_objects WHERE object_id = $1", [note]), ...await rows("SELECT * FROM retrieval_chunks WHERE object_id = $1", [note])];
    expect(JSON.stringify(index)).toContain("platypus");
    const search = async (query: string) => new RetrievalSearchService(database.pool, knowledgeRetrievalRegistry).search({ spaceId: world.space, viewerUserId: userId, query, objectTypes: ["note"] });
    const own = await search("platypus thoughts"), quoted = await search(QUOTE);
    expect(JSON.stringify(own)).toContain(note);
    expect(JSON.stringify(quoted)).not.toContain(note);
    // What an Agent of the person is given of the Note, for its model too.
    const forModel = await readAccount(database.pool, { userId, config: world.config }, { kind: "entry", read: "notes.get", space_id: world.space, params: { noteId: note } });
    expect(JSON.stringify(forModel)).toContain("platypus");
    return JSON.stringify([answers.map((answer) => answer.body), index, own, forModel]);
  };

  it("shows the Note and says of the quote only that it is there", async () => {
    world.as(world.member);
    expect(await excerpts(note)).toEqual([{ id: excerpt, hidden: true }]);
    const text = await delivered(world.member);
    expect(text).toContain("platypus thoughts of my own");
    for (const secret of ["zebrafish", "secret-title", version, item]) expect(text, secret).not.toContain(secret);
    // Whoever can read the original sees it, without being asked.
    await joinProject(world, world.member);
    expect(await excerpts(note)).toMatchObject([{ id: excerpt, hidden: false, quote_text: QUOTE, open_path: expect.any(String), can_share: false }]);
    // Of a Note they know only in summary they learn not even that.
    await shareNote(note, "summary");
    expect((await call("GET", `/notes/${note}/excerpts`)).status).toBe(404);
    const stranger = randomUUID();
    await shareNote(note);
    world.as(stranger);
    expect((await call("GET", `/notes/${note}/excerpts`)).status).toBeGreaterThanOrEqual(400);
  });

  it("shows a shared excerpt, and nothing else of the document", async () => {
    expect((await sharing(excerpt, true)).status).toBe(200);
    world.as(world.member);
    const [seen] = await excerpts(note);
    expect(seen).toMatchObject({ hidden: false, quote_text: QUOTE, page_index: 6, shared: true, can_share: false, open_path: null });
    expect(JSON.stringify(seen)).not.toContain(version);
    // The other ways the Note goes hold the id alone, shared or not.
    expect(await delivered(world.member)).not.toContain("zebrafish");
    for (const path of [`/file-versions/${version}/annotations`, `/file-versions/${version}/annotations/${other}`, `/file-versions/${version}/position`]) expect((await call("GET", path)).status, path).toBe(404);
    expect((await world.open({ kind: "source_item", id: item })).statusCode).toBe(404);
    expect(await documents()).toEqual({ items: [], next_cursor: null });
    // Whoever may write the Note may narrow it, and not widen it again.
    expect((await sharing(excerpt, false)).status).toBe(200);
    expect(await excerpts(note)).toEqual([{ id: excerpt, hidden: true }]);
    expect([(await sharing(excerpt, true)).status, (await convert(excerpt)).status]).toEqual([404, 404]);
  });

  it("tells others nothing of one that was taken out", async () => {
    expect((await sharing(excerpt, true)).status).toBe(200);
    await withNoteWrites(database.pool, (scope) => scope.write({ spaceId: world.space, noteId: note, source: "user_edit", userId: world.owner, content: { kind: "doc", doc: { type: "doc", content: [] } } }));
    expect(await excerpts(note)).toHaveLength(1);
    world.as(world.member);
    expect(await excerpts(note)).toEqual([]);
  });

  it("becomes ordinary text only for somebody who may share the original", async () => {
    const converted = await convert(excerpt);
    expect(converted).toMatchObject({ status: 200, body: { data: { kind: "excerpt", id: excerpt, document_id: null, converted: "text" } } });
    expect(await rows("SELECT plain FROM reader_note_excerpts")).toEqual([{ plain: false }]);
    // The same person, once the PDF comes from a connection: it is not theirs to share.
    const connection = await seedSourceConnection(database.pool, { spaceId: world.space, ownerUserId: world.owner });
    await rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [item, connection]);
    expect(await excerpts(note)).toMatchObject([{ hidden: false, can_share: false }]);
    expect((await sharing(excerpt, true)).status).toBe(422);
    expect((await convert(excerpt)).body.data.converted).toBe("marked");
    expect(await excerpts(note)).toMatchObject([{ hidden: false, plain: true, quote_text: QUOTE }]);
    world.as(world.member);
    expect(await excerpts(note)).toEqual([{ id: excerpt, hidden: true }]);
    // A reference to what a connection delivered hides itself and not the Note around it.
    expect(await delivered(world.member)).toContain("platypus thoughts of my own");
    // Text that was written from it is in the body, and withholds all of it as before.
    await rows(`INSERT INTO provenance_links (id, space_id, source_type, source_id, target_type, target_id, evidence_json, created_at)
      VALUES ($1, $2, 'source_item', $3, 'note', $4, '{}', now())`, [randomUUID(), world.space, item, note]);
    expect((await get("")).status).toBe(404);
    expect((await call("GET", `/notes/${note}/excerpts`)).status).toBe(404);
    world.as(world.owner);
    expect((await get("")).status).toBe(200);
  });
});

describe("while somebody else writes", () => {
  /** Runs the call against a transaction that holds `sql` first, does `meanwhile` once the call waits for it, and commits. */
  async function against<T>(sql: string, params: unknown[], call: () => Promise<T>, meanwhile: (query: (sql: string, params: unknown[]) => Promise<unknown>) => Promise<unknown>): Promise<T> {
    const client = await database.pool.connect();
    try {
      await client.query("BEGIN");
      const pid = (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      await client.query(sql, params);
      const racing = startRacing(call());
      await waitForBlockedBy(database.pool, pid, { settled: racing.settled });
      expect(racing.settled()).toBe(false);
      await meanwhile((each, values) => client.query(each, values));
      await client.query("COMMIT");
      return await racing.outcome;
    } finally { await rollBackAndRelease(client); }
  }
  const LOCK_NOTE = "SELECT id FROM space_objects WHERE id = $1 FOR UPDATE", LOCK_PROJECT = "SELECT id FROM projects WHERE id = $1 FOR UPDATE";
  /** Another Project of the same owner. */
  async function otherProject(): Promise<string> {
    const id = randomUUID();
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, $1, 'active', now(), now())", [id, world.space, world.owner]);
    return id;
  }

  it("the right to share an original is not taken from what was not held", async () => {
    const file = await world.add(pdf("late right"), { target: shared() });
    const note = await add(await mark(file.version_id, textAnchor(QUOTE))), [excerpt] = await excerpts(note.id);
    const connection = await seedSourceConnection(database.pool, { spaceId: world.space, ownerUserId: world.owner });
    const deliver = (id: string | null) => rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [file.use.id, id]);
    const late = (call: () => Promise<any>) => deliver(connection).then(() => against(LOCK_NOTE, [note.id], call, () => deliver(null)));
    for (const call of [() => sharing(excerpt.id, true), () => convert(excerpt.id)]) {
      expect(await late(call)).toMatchObject({ status: 409, body: { error: { code: "operation_conflict" } } });
      expect(await rows("SELECT shared, plain FROM reader_note_excerpts")).toEqual([{ shared: false, plain: false }]);
    }
    // Asked again it is held, and goes through; taking it back needs no right to the original.
    expect((await sharing(excerpt.id, true)).status).toBe(200);
    expect((await late(() => sharing(excerpt.id, false))).status).toBe(200);
    expect(await rows("SELECT shared FROM reader_note_excerpts")).toEqual([{ shared: false }]);
  });

  it("the Project of the Note is held before the file, so that a writer of both waits for nobody", async () => {
    const file = await world.add(pdf("both orders"), { target: shared() }), project = await otherProject();
    const note = await add(await mark(file.version_id, textAnchor(QUOTE))), [excerpt] = await excerpts(note.id), next = await mark(file.version_id, textAnchor("next", { start: 300 }));
    await rows("UPDATE space_objects SET primary_project_id = $2 WHERE id = $1", [note.id, project]);
    const fileId = (await rows("SELECT file_id FROM file_versions WHERE id = $1", [file.version_id]))[0].file_id;
    // The order of the file store: the Project, then the file. Were the file held already, this would end in a deadlock.
    for (const call of [() => sharing(excerpt.id, true), () => add(next)]) {
      await against(LOCK_PROJECT, [project], call as () => Promise<unknown>, (query) => query("SELECT id FROM files WHERE id = $1 FOR UPDATE NOWAIT", [fileId]));
    }
    expect(await excerpts(note.id)).toMatchObject([{ shared: true }, { quote_text: "next" }]);
  });

  // Against the fence of every release across Spaces, as it writes in a Project of both. Whoever locked the Note's Space first would end in a deadlock when it comes after the document's.
  it.each([["before", "file"], ["after", "file"], ["before", "text"], ["after", "text"]] as const)("a Note in a Space %s that of the document (%s) is changed in the same order as both Spaces are released", async (side, kind) => {
    const elsewhere = `${side === "before" ? "00000000" : "ffffffff"}${randomUUID().slice(8)}`, project = randomUUID();
    await rows("INSERT INTO spaces (id, name, type, created_at, updated_at) VALUES ($1, 'Elsewhere', 'team', now(), now())", [elsewhere]);
    await rows("INSERT INTO space_memberships (id, space_id, user_id, role, status, created_at, updated_at) VALUES ($1, $2, $3, 'owner', 'active', now(), now())", [randomUUID(), elsewhere, world.owner]);
    await rows("INSERT INTO projects (id, space_id, owner_user_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, 'Elsewhere', 'active', now(), now())", [project, elsewhere, world.owner]);
    __setContentCreationContextResolverForTests(async () => ({ spaceId: elsewhere, projectId: null, visibility: "private" }));
    const file = await world.add(pdf("two Spaces"), { target: shared() });
    const marked = (quote: string, start: number) => kind === "file" ? mark(file.version_id, textAnchor(quote, { start })) : markText(file.use.id, quote, { start });
    const note = await add(await marked(QUOTE, 5)), next = await marked("next", 300);
    expect((await rows("SELECT space_id FROM space_objects WHERE id = $1", [note.id]))[0].space_id).toBe(elsewhere);
    await rows("UPDATE space_objects SET primary_project_id = $2 WHERE id = $1", [note.id, project]);
    world.as(world.owner, elsewhere);
    const [excerpt] = await excerpts(note.id);
    const scopes = [{ spaceId: world.space, project: world.project }, { spaceId: elsewhere, project }]
      .map((of) => ({ spaceId: of.spaceId, userId: world.owner, refs: [], additionalProjects: [of.project], writtenProjects: [of.project] }));
    for (const write of [() => { world.as(world.owner, elsewhere); return sharing(excerpt.id, true); }, () => { world.as(world.owner); return call("POST", `/annotations/${next}/note`, {}); }]) {
      const holder = await database.pool.connect();
      let racing: Awaited<ReturnType<typeof startInLockOrder<unknown>>> = [];
      try {
        await holder.query("BEGIN");
        await holder.query(LOCK_PROJECT, [side === "before" ? project : world.project]);
        racing = await startInLockOrder<unknown>(database.pool, [() => withTransaction(database.pool, (tx) => lockSourceRetrievalReleaseBatch(tx, scopes)), write]);
        expect(racing.map((each) => each.settled())).toEqual([false, false]);
        await holder.query("COMMIT");
        expect(await Promise.all(racing.map((each) => each.outcome))).toMatchObject([undefined, { status: 200 }]);
      } finally { await rollBackAndRelease(holder); await Promise.all(racing.map((each) => each.done)); }
    }
    world.as(world.owner, elsewhere);
    expect(await excerpts(note.id)).toMatchObject([{ shared: true }, { quote_text: "next" }]);
  });

  it("a Note that goes to another Project meanwhile is a conflict, not a wait in the wrong order", async () => {
    const file = await world.add(pdf("moved note"), { target: shared() }), from = await otherProject(), to = await otherProject();
    const note = await add(await mark(file.version_id, textAnchor(QUOTE))), next = await mark(file.version_id, textAnchor("next", { start: 300 }));
    await rows("UPDATE space_objects SET primary_project_id = $2 WHERE id = $1", [note.id, from]);
    const answer = await against(LOCK_PROJECT, [from], () => call("POST", `/annotations/${next}/note`, {}), (query) => query("UPDATE space_objects SET primary_project_id = $2 WHERE id = $1", [note.id, to]));
    expect(answer.status).toBe(409);
    await add(next);
    expect(await excerpts(note.id)).toHaveLength(2);
  });
});

describe("what a connection delivered", () => {
  it("is nobody's to share, whichever row carries the connection", async () => {
    const connection = await seedSourceConnection(database.pool, { spaceId: world.space, ownerUserId: world.owner });
    const file = await world.add(pdf("delivered"), { target: shared() });
    const note = await add(await mark(file.version_id, textAnchor(QUOTE)));
    await add(await markText(file.use.id, "words of the text"));
    const listed = await excerpts(note.id), may = async () => (await excerpts(note.id)).map((each: any) => each.can_share);
    expect(await may()).toEqual([true, true]);
    // An own item that the connection's next capture came to.
    const [{ id: snapshot }] = await rows("UPDATE source_snapshots SET connection_id = $2 WHERE source_item_id = $1 RETURNING id", [file.use.id, connection]);
    expect(await may()).toEqual([false, false]);
    for (const { id } of listed) {
      expect((await sharing(id, true)).status).toBe(422);
      expect((await convert(id)).body.data.converted).toBe("marked");
    }
    await rows("UPDATE source_snapshots SET connection_id = NULL WHERE id = $1", [snapshot]);
    expect(await may()).toEqual([true, true]);
    // A capture that holds no file: the item's text is the connection's, the PDF is not.
    await rows("INSERT INTO source_snapshots SELECT (jsonb_populate_record(s, jsonb_build_object('id', $2::text, 'connection_id', $3::text, 'artifact_id', NULL, 'content_hash', 'other'))).* FROM source_snapshots s WHERE id = $1", [snapshot, randomUUID(), connection]);
    expect(await may()).toEqual([true, false]);
    await rows("DELETE FROM source_snapshots WHERE connection_id = $1", [connection]);
    // A version that was copied from one the connection delivered.
    const origin = await world.add(pdf("origin"), { target: shared() });
    await rows("UPDATE source_items SET connection_id = $2 WHERE id = $1", [origin.use.id, connection]);
    await rows("UPDATE file_versions SET origin_kind = 'copy', origin_version_id = $2 WHERE id = $1", [file.version_id, origin.version_id]);
    expect(await may()).toEqual([false, false]);
  });
});

it("has room in a Note for as many references as its body names, whatever was taken out of it", async () => {
  const { version_id: version } = await world.add(pdf("limit"), { target: shared() });
  const first = await mark(version, textAnchor(QUOTE)), note = await add(first);
  const left = (count: number) => rows(
    `INSERT INTO reader_note_excerpts SELECT (jsonb_populate_record(e, jsonb_build_object('id', gen_random_uuid()::text))).* FROM reader_note_excerpts e, generate_series(1, $1) LIMIT $1`, [count]);
  await left(READING_EXCERPT_LIMIT);
  await add(await mark(version, textAnchor("one more", { start: 300 })));
  const named = await rows("SELECT id FROM reader_note_excerpts ORDER BY id LIMIT $1", [READING_EXCERPT_LIMIT]);
  await rows("UPDATE notes SET content_json = $2 WHERE object_id = $1", [note.id, JSON.stringify({ type: "doc", content: named.map(({ id }) => ({ type: "readingExcerpt", attrs: { excerptId: id } })) })]);
  expect(await call("POST", `/annotations/${await mark(version, textAnchor("too many", { start: 400 }))}/note`, {})).toMatchObject({ status: 422, code: "excerpt_limit" });
});

it("gives a person of another Space who shares nothing no reference by its id", async () => {
  const { version_id: version } = await world.add(pdf("elsewhere"), { target: shared() });
  const note = await add(await mark(version, textAnchor(QUOTE))), [excerpt] = await excerpts(note.id);
  const viewer = randomUUID();
  await seedSpaceMember(database.pool, { space: world.space, user: viewer });
  world.as(viewer);
  expect([(await sharing(excerpt.id, true)).status, (await convert(excerpt.id)).status, (await call("GET", `/notes/${note.id}/excerpts`)).status]).toEqual([404, 404, 404]);
});
