import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { asNoteAgentReader, noteAgentReadableIds } from "../src/modules/access/noteAgentPrivacy.js";
import { visitNoteTags } from "../src/modules/knowledge/noteBodyIndex.js";
import { backfillNoteMetadata } from "../src/modules/knowledge/noteIndexBackfill.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { changeNoteMetadata, readNoteMetadata, renameNoteTags } from "../src/modules/knowledge/noteMetadata.js";
import { listNoteTypes, saveNoteType } from "../src/modules/knowledge/noteTypes.js";
import { readNoteTagNames, readNoteTodos, readNoteView } from "../src/modules/knowledge/noteViewReads.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { useTestDatabase } from "./support/testDatabase.js";

const db = useTestDatabase(import.meta.filename, { max: 5 });
const spaceId = randomUUID();
const owner = { spaceId, userId: randomUUID() };
const member = { spaceId, userId: randomUUID() };
const repo = () => new PgKnowledgeRepository(db.pool);
const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...content: Record<string, unknown>[]) => ({ type: "doc", content });
const note = async (body = doc(para("old")), visibility = "private") =>
  String((await repo().createNote(owner, { title: randomUUID(), visibility, content_json: body })).id);

beforeAll(async () => {
  if (!db.available) return;
  await db.pool.query("INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES ($1,'Metadata fixture','team',now(),now())", [spaceId]);
  for (const [identity, role] of [[owner, "owner"], [member, "member"]] as const) {
    await db.pool.query(`INSERT INTO users (id,display_name,status,email,registration_source,created_at,updated_at)
      VALUES ($1::varchar,$2,'active',$1::text||'@test.invalid','system',now(),now())`, [identity.userId, role]);
    await db.pool.query(`INSERT INTO space_memberships (id,space_id,user_id,role,status,created_at,updated_at)
      VALUES ($1,$2,$3,$4,'active',now(),now())`, [randomUUID(), spaceId, identity.userId, role]);
  }
});

afterEach(() => { __setAuthIdentityForTests(null); });

describe("Note metadata in real PostgreSQL", () => {
  it("seeds one bilingual catalog concurrently and requires an administrator to change it", async () => {
    const pages = await Promise.all([listNoteTypes(db.pool, owner), listNoteTypes(db.pool, member)]);
    expect(pages.map(page => page.items.length)).toEqual([7, 7]);
    expect(pages[0]!.items.map(type => type.id)).toEqual(pages[1]!.items.map(type => type.id));
    const type = pages[0]!.items[0]!;
    await expect(saveNoteType(db.pool, member, type.id, { ...type, expected_revision: type.revision })).rejects.toMatchObject({ statusCode: 403 });
  });

  it("merges disjoint property writes, refuses stale writes, and retains values across type changes", async () => {
    const id = await note();
    const book = (await listNoteTypes(db.pool, owner)).items.find(type => type.builtin === "book")!;
    await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: book.id });
    await Promise.all([
      changeNoteMetadata(db.pool, owner, id, { action: "property", property_id: "book-author", expected: 0, value: "Ada" }),
      changeNoteMetadata(db.pool, owner, id, { action: "property", property_id: "book-rating", expected: 0, value: 4 }),
    ]);
    await expect(changeNoteMetadata(db.pool, owner, id, { action: "property", property_id: "book-rating", expected: 0, value: 5 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(changeNoteMetadata(db.pool, member, id, { action: "tag", tag: "denied", present: true })).rejects.toMatchObject({ statusCode: 404 });
    await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: null });
    const detached = await readNoteMetadata(db.pool, owner, id);
    expect(detached.values["book-author"]?.value).toBe("Ada");
    await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: book.id });
    const restored = await readNoteMetadata(db.pool, owner, id);
    expect(restored.values["book-rating"]?.value).toBe(4);
    expect((await db.pool.query("SELECT 1 FROM note_metadata_history WHERE space_id=$1 AND note_id=$2", [spaceId, id])).rowCount).toBe(6);
  });

  it("changes local property display without clearing its value and hides unauthorized linked titles", async () => {
    const id = await note(doc(para("Shared summary")), "space_shared");
    const target = await note(doc(para("Owner-only related Note")));
    const snapshot = await changeNoteMetadata(db.pool, owner, id, { action: "property", property_id: "local-link", expected: 0,
      definition: { id: "local-link", label: "Attachment", kind: "note", show: "always" }, value: target });
    const saved = snapshot.values["local-link"]!;
    await changeNoteMetadata(db.pool, owner, id, { action: "local_display", property_id: "local-link",
      expected: saved.revision, show: "hidden", order: 2 });
    expect((await readNoteMetadata(db.pool, owner, id)).values["local-link"]).toMatchObject({ value: target, definition: { show: "hidden", order: 2 } });
    expect((await readNoteMetadata(db.pool, member, id)).values["local-link"]).toMatchObject({ value: null, target_title: null, target_unavailable: true });
    const agentView = () => asNoteAgentReader({}, () => repo().getAgentNoteMetadata(member, id));
    expect((await agentView())?.values["local-link"]).toMatchObject({ value: null });
    await db.pool.query("UPDATE space_objects SET visibility='space_shared' WHERE id=$1", [target]);
    expect((await agentView())?.values["local-link"]).toMatchObject({ value: target, target_title: expect.any(String) });
    await db.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [target]);
    expect((await repo().noteLinks(owner, target, true)).map(link => link.source_id)).toContain(id);
    await expect(repo().noteLinks(member, target, true)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("creates a Note from a template and refuses to replace an existing body", async () => {
    const type = await saveNoteType(db.pool, owner, null, {
      name: "Template fixture", active: true, agent_private: false, display_mode: "outline",
      properties: [{ id: "initial-value", label: "Initial", kind: "text", show: "always" }],
      templates: [{ id: "starter", label: "Starter", body: doc(para("Prepared text")), values: { "initial-value": "Seed value" } }],
    });
    const result = await repo().createNote(owner, { title: "From template", note_type_id: type.id, template_id: "starter" });
    expect(result).toMatchObject({ plain_text: "Prepared text", type_display_mode: "outline" });
    expect((await readNoteMetadata(db.pool, owner, String(result.id))).values["initial-value"]?.value).toBe("Seed value");
    await expect(changeNoteMetadata(db.pool, owner, String(result.id), { action: "template", template_id: "starter" })).rejects.toMatchObject({ statusCode: 409 });
    const blank = await note(doc({ type: "paragraph" }));
    await changeNoteMetadata(db.pool, owner, blank, { action: "type", type_id: type.id });
    await changeNoteMetadata(db.pool, owner, blank, { action: "template", template_id: "starter" });
    expect(await repo().getNote(owner, blank)).toMatchObject({ version: 2, plain_text: "Prepared text" });
  });

  it("unites manual and body tags, matches the full filtered set, and renames through body revisions", async () => {
    const id = await note(doc(para("#研究/方法 https://example.test/#anchor #fff `#code`"), {
      type: "codeBlock", content: [{ type: "text", text: "#skip" }],
    }), "space_shared");
    const secret = await note(doc(para("#secret")));
    await changeNoteMetadata(db.pool, owner, id, { action: "tag", tag: "研究/方法", present: true });
    expect((await readNoteMetadata(db.pool, owner, id)).tags).toEqual([{ tag: "研究/方法", from_body: true, manual: true }]);
    expect(await readNoteTagNames(db.pool, member.userId, spaceId, "")).toEqual(["研究/方法"]);
    const page = await readNoteView(db.pool, member.userId, spaceId, { mode: "table", sort: "title", tag: "研究/方法" }, 0);
    expect(page.items.map(item => item.id)).toEqual([id]);
    expect(page.items.some(item => item.id === secret)).toBe(false);
    expect(await renameNoteTags(db.pool, owner, "研究/方法", "资料/方法", "")).toMatchObject({ changed: 1, skipped: 0 });
    expect((await repo().getNote(owner, id))?.version).toBe(2);
    expect((await readNoteMetadata(db.pool, owner, id)).tags).toEqual([{ tag: "资料/方法", from_body: true, manual: true }]);
  });

  it("maintains the to-do index through a writeback and the ordinary revision restore", async () => {
    const id = await note(doc({ type: "taskList", content: [
      { type: "taskItem", attrs: { blockId: "todo-a", checked: false, dueOn: "2026-12-26" }, content: [para("Check the source")] },
    ] }));
    await db.pool.query("DELETE FROM note_todos WHERE space_id=$1 AND note_id=$2", [spaceId, id]);
    await db.pool.query("UPDATE notes SET indexed_version=0 WHERE space_id=$1 AND object_id=$2", [spaceId, id]);
    await backfillNoteMetadata(db.pool);
    expect((await readNoteTodos(db.pool, owner, spaceId, { offset: 0, today: "2026-12-26", due: "today", status: "open", note_id: id })).items[0])
      .toMatchObject({ block_id: "todo-a", checked: false, can_edit: true });
    await changeNoteMetadata(db.pool, owner, id, { action: "todo", block_id: "todo-a", checked: true, expected_checked: false });
    expect((await repo().getNote(owner, id))?.version).toBe(2);
    expect((await readNoteTodos(db.pool, owner, spaceId, { offset: 0, today: "2026-12-26", status: "done", note_id: id })).items[0])
      .toMatchObject({ checked: true });
    await expect(changeNoteMetadata(db.pool, owner, id, { action: "todo", block_id: "gone", checked: true })).rejects.toMatchObject({ statusCode: 409 });
    const { withNoteWrites } = await import("../src/modules/knowledge/noteWriter.js");
    await withNoteWrites(db.pool, scope => scope.rollback({ spaceId, noteId: id, userId: owner.userId, toVersion: 1, expectVersion: 2 }));
    expect((await readNoteTodos(db.pool, owner, spaceId, { offset: 0, today: "2026-12-26", status: "open", note_id: id })).items).toHaveLength(1);
  });

  it("preserves human visibility while refusing Agent detail, related links, list and retrieval after a private change", async () => {
    const privateType = await saveNoteType(db.pool, owner, null, { name: "Diary", agent_private: true, active: true,
      display_mode: "document", properties: [], templates: [] });
    const id = await note(doc(para("public-looking text")), "space_shared");
    expect((await db.pool.query("SELECT 1 FROM retrieval_objects WHERE space_id=$1 AND object_type='note' AND object_id=$2", [spaceId, id])).rowCount).toBe(1);
    const { RetrievalProjectionService } = await import("../src/modules/retrieval/projectionService.js");
    const reindex = vi.spyOn(RetrievalProjectionService.prototype, "reindex")
      .mockRejectedValueOnce(new Error("Review fixture: transient projection failure"));
    try {
      await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: privateType.id, confirm_private: true });
      expect(reindex).toHaveBeenCalled();
    } finally { reindex.mockRestore(); }
    expect(await repo().getNote(member, id)).not.toBeNull();
    expect(await asNoteAgentReader({}, () => repo().getNote(member, id))).toBeNull();
    expect(await noteAgentReadableIds(db.pool, spaceId, [id])).toEqual(new Set());
    const modelPage = await repo().noteListModelBatch(owner, { q: "public-looking", status: "active", projectId: null, collectionId: null, collectionIds: null, limit: 20, offset: 0 });
    expect(modelPage.items).toHaveLength(0);
    expect((await db.pool.query("SELECT 1 FROM retrieval_objects WHERE space_id=$1 AND object_type='note' AND object_id=$2", [spaceId, id])).rowCount).toBe(0);
    await expect(changeNoteMetadata(db.pool, member, id, { action: "type", type_id: null, confirm_private: true })).rejects.toMatchObject({ statusCode: 409 });
    await expect(saveNoteType(db.pool, owner, privateType.id, { ...privateType, agent_private: false,
      expected_revision: privateType.revision, confirm_private: true })).rejects.toMatchObject({ statusCode: 409 });
    await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: null, confirm_private: true });
    expect(await asNoteAgentReader({}, () => repo().getNote(member, id))).not.toBeNull();
  });
  it("recognizes tags across formatting runs and excludes URL anchors and numeric markers", () => {
    const body = doc({ type: "paragraph", content: [
      { type: "text", text: "中文#标签，https://a.com，#点 #1 #2026 page.html#anchor #re" },
      { type: "text", text: "search", marks: [{ type: "bold" }] },
    ] });
    expect([...visitNoteTags(body)].sort()).toEqual(["research", "标签", "点"]);
    visitNoteTags(body, tag => tag === "research" ? "reading" : tag);
    expect([...visitNoteTags(body)].sort()).toEqual(["reading", "标签", "点"]);
  });

  it("indexes plain text, rejects an invalid body tag rename, and leaves manual-only body versions alone", async () => {
    const result = await repo().createNote(owner, { title: "From quick capture", plain_text: "Entry #quick-capture", visibility: "private" });
    const id = String(result.id);
    expect((await readNoteMetadata(db.pool, owner, id)).tags).toContainEqual({ tag: "quick-capture", from_body: true, manual: false });
    for (const to of ["cafe", "2026", "j".repeat(101)]) {
      await expect(renameNoteTags(db.pool, owner, "quick-capture", to, "")).rejects.toMatchObject({ statusCode: 422 });
    }
    await changeNoteMetadata(db.pool, owner, id, { action: "tag", tag: "manual-source", present: true });
    await db.pool.query("UPDATE notes SET content_schema_version=999 WHERE space_id=$1 AND object_id=$2", [spaceId, id]);
    expect(await renameNoteTags(db.pool, owner, "manual-source", "manual-target", "")).toMatchObject({ changed: 1 });
    const current = await readNoteMetadata(db.pool, owner, id);
    expect(current.tags).toContainEqual({ tag: "manual-target", from_body: false, manual: true });
    expect((await db.pool.query("SELECT version FROM notes WHERE object_id=$1", [id])).rows[0]?.version).toBe(1);
  });

  it("keeps empty local definitions and restores historical type and values", async () => {
    const id = await note();
    const type = (await listNoteTypes(db.pool, owner)).items.find(type => type.builtin === "book")!;
    await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: type.id });
    const definition = { id: "local-clear", label: "Local", kind: "text", show: "always" } as const;
    const full = await changeNoteMetadata(db.pool, owner, id, { action: "property", definition, property_id: definition.id, expected: 0, value: "original" });
    const empty = await changeNoteMetadata(db.pool, owner, id, { action: "property", property_id: definition.id,
      expected: full.values[definition.id]!.revision, value: null });
    expect(empty.values[definition.id]).toMatchObject({ definition, local: true, value: null });
    const removed = await changeNoteMetadata(db.pool, owner, id, { action: "remove_local", property_id: definition.id, expected: empty.values[definition.id]!.revision });
    expect(removed.values[definition.id]).toBeUndefined();
    const untyped = await changeNoteMetadata(db.pool, owner, id, { action: "type", type_id: null });
    const restored = await changeNoteMetadata(db.pool, owner, id, { action: "restore", revision: full.revision, expected: untyped.revision });
    expect(restored).toMatchObject({ type_id: type.id, values: { [definition.id]: { value: "original" } } });
    const { buildModuleServer } = await import("./support/moduleServer.js");
    const { loadConfig } = await import("../src/config.js");
    const { registerNoteMetadataRoutes } = await import("../src/modules/knowledge/noteMetadataRoutes.js");
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      [{ name: "knowledge", registerRoutes: registerNoteMetadataRoutes }]);
    __setAuthIdentityForTests(owner);
    try {
      const response = await app.inject({ url: `/api/v1/knowledge/notes/${id}/metadata/history` });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()[0]).toMatchObject({ type_id: type.id, type_changed: true, changed_properties: ["Local"] });
    } finally {
      await app.close();
    }
  });

  it("saves a Note view, replaces it under the same name, and deletes it", async () => {
    const { buildModuleServer } = await import("./support/moduleServer.js");
    const { loadConfig } = await import("../src/config.js");
    const { registerNoteMetadataRoutes } = await import("../src/modules/knowledge/noteMetadataRoutes.js");
    const app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }),
      [{ name: "knowledge", registerRoutes: registerNoteMetadataRoutes }]);
    __setAuthIdentityForTests(owner);
    const url = "/api/v1/me/note-views";
    const save = (q: string) => app.inject({ method: "PUT", url, payload: { name: "Reading", definition: { mode: "list", q } } });
    const views = async () => (await app.inject({ url })).json();
    try {
      for (const q of ["first", "second"]) {
        const saved = await save(q);
        expect(saved.statusCode, saved.body).toBe(200);
        expect(await views()).toEqual([{ name: "Reading", definition: expect.objectContaining({ q }) }]);
      }
      expect((await app.inject({ method: "DELETE", url: `${url}?name=Reading` })).json()).toEqual({ deleted: true });
      expect(await views()).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it("keeps indexing later notes when a backfill entry cannot be indexed", async () => {
    const bad = await note();
    const good = await note(doc(para("#backfill-healthy")));
    await db.pool.query("DELETE FROM note_tags WHERE note_id=$1", [good]);
    await db.pool.query("UPDATE notes SET indexed_version=0 WHERE object_id=ANY($1::varchar[])", [[bad, good]]);
    await db.pool.query(`CREATE FUNCTION test_note_index_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.object_id::text = TG_ARGV[0] AND NEW.indexed_version>0 THEN
        RAISE EXCEPTION 'test indexing failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER test_note_index_failure BEFORE UPDATE OF indexed_version ON notes
        FOR EACH ROW EXECUTE FUNCTION test_note_index_failure('${bad}');`);
    try { await backfillNoteMetadata(db.pool); }
    finally { await db.pool.query("DROP TRIGGER test_note_index_failure ON notes; DROP FUNCTION test_note_index_failure()"); }
    expect((await readNoteMetadata(db.pool, owner, good)).tags.map(row => row.tag)).toContain("backfill-healthy");
    expect((await db.pool.query("SELECT indexed_version FROM notes WHERE object_id=$1", [bad])).rows[0]?.indexed_version).toBeLessThan(0);
  });

  it("filters Source lineage before view offsets, tag grouping and Task deduplication", async () => {
    const ids = Array.from({ length: 252 }, () => randomUUID()).sort();
    const protectedId = ids[0]!, visibleId = ids.at(-1)!, task = randomUUID();
    await db.pool.query(`INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,created_at,updated_at)
      SELECT id,$2,'note','Pagination lineage fixture','space_shared',$3,now(),now() FROM unnest($1::varchar[]) AS note(id)`,
    [ids, spaceId, owner.userId]);
    await db.pool.query(`INSERT INTO notes(object_id,space_id,status,content_format,content_schema_version,indexed_version)
      SELECT id,$2,'active','prosemirror_json',1,1 FROM unnest($1::varchar[]) AS note(id)`, [ids, spaceId]);
    await db.pool.query(`INSERT INTO provenance_links(id,space_id,target_type,target_id,source_type,source_id,evidence_json,created_at)
      SELECT gen_random_uuid()::text,$2,'note',id,'source_item',gen_random_uuid()::text,
        jsonb_build_object('source_connection_ids', jsonb_build_array(gen_random_uuid()::text)),now()
      FROM unnest($1::varchar[]) AS note(id)`, [ids.slice(0, 42), spaceId]);
    await db.pool.query(`INSERT INTO note_tags(space_id,note_id,tag,from_body)
      SELECT $2,id,'paging-a',true FROM unnest($1::varchar[]) AS note(id)`, [ids, spaceId]);
    await db.pool.query("INSERT INTO note_tags(space_id,note_id,tag,manual) VALUES ($1,$2,'paging-z',true)", [spaceId, visibleId]);
    await db.pool.query(`INSERT INTO tasks(id,space_id,title,status,visibility,access_level,created_by_user_id,owner_user_id,created_at,updated_at)
      VALUES ($1,$2,'Shared task','ready','space_shared','full',$3,$3,now(),now())`, [task, spaceId, owner.userId]);
    await db.pool.query(`INSERT INTO note_todos(space_id,note_id,block_id,label,checked,task_space_id,task_id)
      VALUES ($1,$2,'a','Hidden copy',false,$1,$4), ($1,$3,'b','Visible copy',false,$1,$4)`, [spaceId, protectedId, visibleId, task]);

    const page = await readNoteView(db.pool, member.userId, spaceId, { q: "Pagination lineage fixture", mode: "list", sort: "title" }, 0);
    expect(page.items.map(row => row.id)).toEqual(ids.slice(42, 82));
    expect(await readNoteTagNames(db.pool, member.userId, spaceId, "paging")).toEqual(["paging-a", "paging-z"]);
    const todos = await readNoteTodos(db.pool, member, spaceId, { today: "2026-12-26", offset: 0, status: "open" });
    expect(todos.items.filter(row => row.converted).map(row => row.id)).toContain(visibleId);
  });

  it("filters embedded and relative private Note references from Agent work documents", async () => {
    const { listAgentWorkDocuments } = await import("../src/modules/projectWorkDocs/documents.js");
    const projectId = randomUUID();
    await db.pool.query(`INSERT INTO projects(id,space_id,name,status,owner_user_id,created_at,updated_at)
      VALUES ($1,$2,'Projection fixture','active',$3,now(),now())`, [projectId, spaceId, owner.userId]);
    const ordinary = await note(), secret = await note();
    const type = await saveNoteType(db.pool, owner, null, { name: "Projection private", active: true,
      agent_private: true, display_mode: "document", properties: [], templates: [] });
    await changeNoteMetadata(db.pool, owner, secret, { action: "type", type_id: type.id, confirm_private: true });
    const reference = (href: string, text: string) => ({ type: "paragraph",
      content: [{ type: "text", text, marks: [{ type: "link", attrs: { href } }] }] });
    const body = doc(para("Public introduction"), reference("./" + secret, "Private labelled reference"),
      reference("./" + ordinary, "Public labelled reference"),
      reference("https://example.com/blog/notes/hello", "External labelled reference"),
      reference("https://rainver.example/notes/" + secret, "Absolute private reference"),
      { type: "noteBlockReference", attrs: { noteId: secret, sourceBlockId: "one", version: null } },
      { type: "paragraph", content: [{ type: "notePointer", attrs: { spaceId, noteId: secret, sourceBlockId: null, version: null } }] });
    const host = await note();
    await db.pool.query("UPDATE space_objects SET primary_project_id=$1 WHERE id=$2", [projectId, host]);
    await db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [host, JSON.stringify(body)]);
    await db.pool.query(`INSERT INTO project_work_doc_documents(space_id,note_id,project_id,slot_code,structure_version,created_at,updated_at)
      VALUES ($1,$2,$3,'00','fixture',now(),now())`, [spaceId, host, projectId]);
    const result = JSON.stringify((await listAgentWorkDocuments(db.pool, spaceId, projectId, "https://rainver.example"))[0]?.content_json);
    expect(result).toContain("Public introduction");
    expect(result).toContain("Public labelled reference");
    expect(result).toContain("External labelled reference");
    expect(result).not.toContain("Absolute private reference");
    expect(result).not.toContain("Private labelled reference");
    expect(result).not.toContain(secret);
  });

  it("renames a manual tag when the body index still says the old body tag exists", async () => {
    const id = await note(doc(para("There is no body tag")));
    await changeNoteMetadata(db.pool, owner, id, { action: "tag", tag: "stale-tag", present: true });
    await db.pool.query("UPDATE note_tags SET from_body=true WHERE space_id=$1 AND note_id=$2 AND tag='stale-tag'", [spaceId, id]);
    const version = (await repo().getNote(owner, id))?.version;
    expect(await renameNoteTags(db.pool, owner, "stale-tag", "new-tag", "")).toMatchObject({ changed: 1 });
    expect((await readNoteMetadata(db.pool, owner, id)).tags).toEqual([{ tag: "new-tag", manual: true, from_body: false }]);
    expect((await repo().getNote(owner, id))?.version).toBe(version);
  });

});
