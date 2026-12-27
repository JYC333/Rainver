import { offlineBrowser } from "./support/offlineNotesBrowser.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, it, expect } from "vitest";
import { useTestDatabase } from "./support/testDatabase.js";
import { seedSpaceOwnerProject, seedSpaceMember } from "./support/domainSeeds.js";
import { buildModuleServer } from "./support/moduleServer.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { __setAuthIdentityForTests } from "../src/modules/auth/identity.js";
import { loadConfig } from "../src/config.js";
import { OFFLINE_ATTACHMENT_MAX_BYTES, OFFLINE_NOTE_DENIED, OFFLINE_SCOPE_CHANGED } from "@rainver/protocol";
import { initialState } from "../src/modules/knowledge/offlineBody.js";
import { __setProviderHttpClientForTests } from "../src/modules/providers/invocation/invocation.js";
import { updateSpaceRetrievalSettings } from "../src/modules/retrieval/settings.js";
import { seedTestModelProvider } from "./support/providerTaskFixture.js";
import { openAiChatResponse } from "./support/piAiHttp.js";

const db = useTestDatabase(import.meta.filename);
const space = randomUUID(),
  account = randomUUID(),
  project = randomUUID(),
  other = randomUUID();
const identity = { spaceId: space, userId: account };
const block = (blockId: string, text: string) => ({
  type: "paragraph",
  attrs: { blockId },
  content: [{ type: "text", text }],
});
const body = { type: "doc", content: [block("a", "30"), block("b", "old")] };
let app: ReturnType<typeof buildModuleServer>, repo: PgKnowledgeRepository;
beforeAll(async () => {
  await seedSpaceOwnerProject(db.pool, { space, owner: account, project });
  await seedSpaceMember(db.pool, { space, user: other });
  app = buildModuleServer(loadConfig({ SERVER_DATABASE_URL: db.connectionUri }), [knowledgeModule]);
  repo = new PgKnowledgeRepository(db.pool);
  __setAuthIdentityForTests(identity);
});
afterAll(async () => {
  __setAuthIdentityForTests(null);
  await app?.close();
});
async function call(data: object, status = 200) {
  const r = await app.inject({
    method: "POST",
    url: "/api/v1/knowledge/notes/offline",
    payload: { space, account, ...data },
  });
  expect(r.statusCode, r.body.slice(0, 350)).toBe(status);
  return r.json();
}
const push = (note: string, change: object, operation = randomUUID()) => ({
  action: "push",
  operation,
  note,
  change,
});

it("serves a consistent offline body for legacy blank and plain-text Notes without rewriting history", async () => {
  const plain_text = "  保留原文\nline\n\nsecond  ";
  const legacy = await repo.createNote(identity, { title: "legacy text", plain_text });
  const blank = await repo.createNote(identity, { title: "legacy blank" });
  const missing = await repo.createNote(identity, { title: "missing", content_json: body });
  await db.pool.query("UPDATE notes SET content_json='null'::jsonb WHERE object_id=$1", [missing.id]);
  const oldGeneration = randomUUID();
  await db.pool.query(
    "INSERT INTO note_offline_bases(note_id,version,state,generation) VALUES($1,1,$2,$3)",
    [legacy.id, initialState({}), oldGeneration],
  );
  const first = (await call({ action: "read", note: legacy.id })).note;
  expect(first.base.generation).not.toBe(oldGeneration);
  expect(first.detail.plain_text).toBe(plain_text.trim());
  expect(first.detail.content_json).toEqual({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "保留原文\nline" }] },
      { type: "paragraph", content: [{ type: "text", text: "second" }] },
    ],
  });
  expect((await call({ action: "read", note: blank.id })).note.detail.content_json)
    .toEqual({ type: "doc", content: [{ type: "paragraph" }] });
  await call({ action: "read", note: missing.id }, 422);
  expect((await call({ action: "list" })).items.find((item: { id: string }) => item.id === missing.id).base).toBeNull();
  await db.pool.query("UPDATE notes SET content_json=$2::jsonb WHERE object_id=$1", [missing.id, JSON.stringify(body)]);
  expect((await db.pool.query("SELECT content_json FROM note_revisions WHERE note_id=$1", [legacy.id])).rows)
    .toEqual([{ content_json: {} }]);
  const renamed = (await call(push(String(legacy.id), { kind: "rename", title: "still has its text", base: first.base }))).note;
  expect(renamed.detail.plain_text).toBe(plain_text.trim());
  expect((await call({ action: "read", note: legacy.id })).note.state).toBe(renamed.state);
});

it("sends only the selected paragraph through the owner's provider, honoring egress and the exact head", async () => {
  const home = await mkdtemp(join(tmpdir(), "rainver-notes-merge-"));
  const config = loadConfig({ SERVER_DATABASE_URL: db.connectionUri, RAINVER_HOME: home });
  const isolatedApp = buildModuleServer(config, [knowledgeModule]);
  try {
    const provider = await seedTestModelProvider(db.pool, { space, owner: account, config });
    const note = randomUUID();
    const draft = { type: "doc", content: [block("merge", "original"), block("unrelated", "exclude this paragraph")] };
    const first = (await call(push(note, { kind: "create", body: draft, title: "private title" }))).note;
    const current = (await call(push(note, {
      kind: "edit", base: first.base, length: 2, slots: { 0: block("merge", "cloud") },
    }))).note;
    const requests: unknown[] = [];
    let finish_reason = "stop";
    __setProviderHttpClientForTests({ fetch: async (_input, init) => {
      requests.push(JSON.parse(String(init?.body)));
      return openAiChatResponse({ choices: [{ message: { content: "suggested paragraph" }, finish_reason }], model: "test-model", usage: {} });
    } });
    const request = (override: object = {}) => isolatedApp.inject({
      method: "POST", url: "/api/v1/knowledge/notes/offline/merge-suggestion",
      payload: { account, space, note, provider, ancestor: first.base, head: current.base, block: "merge", text: "local", ...override },
    });
    expect((await request({ account: other })).statusCode).toBe(404);
    expect((await request({ head: first.base })).statusCode).toBe(409);
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: false });
    expect((await request()).statusCode).toBe(403);
    expect(requests).toHaveLength(0);
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    const reply = await request();
    expect(reply.statusCode, reply.body).toBe(200);
    expect(reply.json()).toEqual({ text: "suggested paragraph" });
    expect(requests).toHaveLength(1);
    const sent = JSON.stringify(requests[0]);
    expect(sent).toContain("original");
    expect(sent).toContain("local");
    expect(sent).toContain("cloud");
    expect(sent).not.toContain("exclude this paragraph");
    expect(sent).not.toContain("private title");
    for (finish_reason of ["end_turn", "completed", "stop_sequence"]) {
      const completed = await request();
      expect(completed.statusCode, completed.body).toBe(200);
      expect(completed.json()).toEqual({ text: "suggested paragraph" });
    }
    finish_reason = "length";
    expect((await request({ text: "中".repeat(2800) })).statusCode).toBe(502);
    expect((await call({ action: "read", note })).note.base).toEqual(current.base);
  } finally {
    __setProviderHttpClientForTests(null);
    await updateSpaceRetrievalSettings(db.pool, space, { external_egress_enabled: true });
    await isolatedApp.close();
    await rm(home, { recursive: true, force: true });
  }
});
it("merges only independent blocks, fences resolution, rejects overlapping online edits and rechecks replay", async () => {
  const note = randomUUID();
  const create = push(note, { kind: "create", body, title: "mine", project });
  const first = (await call(create)).note;
  expect((await call(create)).result).toBe("replay");
  expect(
    (await db.pool.query("SELECT visibility FROM space_objects WHERE id=$1", [note])).rows[0].visibility,
  ).toBe("private");
  expect((await call({ action: "read", note })).note.state).toBe(first.state);
  const edit = (slots: object, base = first.base, resolve = false) =>
    push(note, { kind: "edit", base, slots, length: 2, resolve });
  const left = edit({ 0: block("a", "50") });
  const second = (await call(left)).note;
  expect((await call(left)).result).toBe("replay");
  expect((await call(edit({ 0: block("a", "60") }))).result).toBe("conflict");
  expect(
    (await call(push(note, { kind: "edit", base: first.base, length: 1, slots: { 0: block("b", "old") } })))
      .result,
  ).toBe("conflict");
  const merged = (await call(edit({ 1: block("b", "new") }))).note;
  expect(merged.detail.content_json.content).toEqual([block("a", "50"), block("b", "new")]);
  expect(merged.base.version).toBe(3);
  expect((await call(edit({ 0: block("a", "60") }, second.base, true))).result).toBe("conflict");
  await repo.updateNote(identity, note, { expect_version: 3, content_json: body });
  expect((await call(edit({ 1: block("b", "again") }, merged.base))).result).toBe("conflict");
  expect((await db.pool.query("SELECT * FROM note_revisions WHERE note_id=$1", [note])).rows).toHaveLength(4);
  await db.pool.query("UPDATE space_objects SET owner_user_id=$2 WHERE id=$1", [note, other]);
  await call(left, 404);
  expect((await call({ action: "list" })).items.map((i: { id: string }) => i.id)).not.toContain(note);
});
it("excludes received shares and other accounts, includes outgoing, checks attachments and status versions", async () => {
  const received = await repo.createNote(
    { ...identity, userId: other },
    { title: "not mine", visibility: "space_shared", content_json: body },
  );
  const mine = await repo.createNote(identity, {
    title: "shared",
    visibility: "space_shared",
    content_json: body,
  });
  const note = String(mine.id);
  await call({ action: "read", note });
  const { items } = await call({ action: "list" });
  expect(items.map((i: { id: string }) => i.id)).toContain(note);
  expect(items.map((i: { id: string }) => i.id)).not.toContain(received.id);
  const base = items.find((i: { id: string }) => i.id === note).base;
  expect((await call({ action: "read", note: received.id }, 404)).code).toBe(OFFLINE_NOTE_DENIED);
  expect((await call({ action: "read", note, account: other }, 404)).code).toBe(OFFLINE_SCOPE_CHANGED);
  await call({ ...push(note, { kind: "status", status: "deleted", base: base }), space: randomUUID() }, 404);
  const data = Buffer.alloc(OFFLINE_ATTACHMENT_MAX_BYTES, 42).toString("base64");
  const file = push(note, { kind: "upload", filename: "file", data, base });
  await call(file);
  const saved = (await call(file)).note;
  expect(saved.files).toHaveLength(1);
  expect(saved.files[0].size).toBe(OFFLINE_ATTACHMENT_MAX_BYTES);
  expect((await call({ action: "download", note, file: file.operation })).data === data).toBe(true);
  expect((await call(push(note, { kind: "status", status: "deleted", base: base }))).result).toBe("conflict");
  expect(
    (await call(push(note, { kind: "status", status: "deleted", base: saved.base }))).note.detail.status,
  ).toBe("deleted");
  await call(
    push(note, { kind: "favorite", enabled: true, visibility: "space_shared", base: saved.base }),
    422,
  );
});
it("persists across tabs and merges across isolated browser stores", async () =>
  offlineBrowser(app, account, space));

it("keeps stable inter-note pointers, pins and private organizer overlays without expanding source scope", async () => {
  const left = randomUUID(),
    right = randomUUID();
  const link = (noteId: string) => ({
    type: "doc",
    content: [
      {
        type: "blockquote",
        attrs: { blockId: "outer" },
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "#tag " },
              {
                type: "notePointer",
                attrs: {
                  spaceId: space,
                  noteId,
                  sourceBlockId: "outer",
                  version: 1,
                  preview: "must not persist",
                },
              },
            ],
          },
        ],
      },
    ],
  });
  const first = (await call(push(left, { kind: "create", title: "left", body: link(right) }))).note;
  const second = (await call(push(right, { kind: "create", title: "right", body: link(left) }))).note;
  expect(first.detail.plain_text).toContain("#tag");
  expect(JSON.stringify(first.detail.content_json)).not.toContain("must not persist");
  expect(second.detail.content_json.content[0].content[0].content[1].attrs).toMatchObject({
    noteId: left,
    version: 1,
  });
  const folder = (await repo.createNoteCollection(identity, { name: "Personal" })).id;
  const placed = (await call(push(left, { kind: "place", base: first.base, folder, position: 2 }))).note;
  expect(placed.folders[String(folder)]).toEqual({ removed: false, position: 2 });
  const star = push(left, { kind: "favorite", enabled: true, base: placed.base });
  expect((await call(star)).note.favorite).toBe(true);
  expect((await call(push(left, { kind: "remove", base: placed.base, folder }))).result).toBe("conflict");
  const team = randomUUID();
  await db.pool.query(
    "INSERT INTO spaces(id,name,type,created_at,updated_at) VALUES($1,'Team','team',now(),now())",
    [team],
  );
  await db.pool.query(
    "INSERT INTO space_memberships(id,space_id,user_id,role,status,created_at,updated_at) VALUES($1,$2,$3,'owner','active',now(),now())",
    [randomUUID(), team, account],
  );
  const foreign = await repo.createNote(
    { userId: account, spaceId: team },
    { title: "team", content_json: body },
  );
  try {
    __setAuthIdentityForTests({ userId: account, spaceId: team });
    await call({ action: "list", space: team }, 404);
    await call({ action: "read", space: team, note: foreign.id }, 404);
    __setAuthIdentityForTests({ userId: other, spaceId: space });
    await call({ ...star, account: other }, 404);
  } finally {
    __setAuthIdentityForTests(identity);
  }
  await expect(repo.updateNote(identity, left, { content_json: body })).rejects.toMatchObject({
    statusCode: 409,
  });
  const { items } = await call({ action: "list" });
  expect(items.map((row: { id: string }) => row.id)).not.toContain(foreign.id);
  const current = items.find((row: { id: string }) => row.id === left).base;
  expect(
    (
      await call(
        push(left, { kind: "edit", length: 0, slots: {}, base: { ...current, stateHash: "0".repeat(64) } }),
      )
    ).result,
  ).toBe("conflict");
  await call(push(left, { kind: "edit", length: 1, slots: { 0: { type: "script" } }, base: current }), 422);
});

it("does not resurrect a purged offline creation on delayed retry", async () => {
  const note = randomUUID();
  const creation = push(note, { kind: "create", body, title: "ephemeral" });
  const made = (await call(creation)).note;
  await call(push(note, { kind: "status", status: "deleted", base: made.base }));
  await db.pool.query("UPDATE space_objects SET deleted_at=now()-interval '1 year' WHERE id=$1", [note]);
  await repo.purgeDeletedNotes(identity);
  await call(creation, 404);
  expect((await db.pool.query("SELECT 1 FROM notes WHERE object_id=$1", [note])).rows).toHaveLength(0);
});

it("merges across independent online and shared saves but fences rollback and trash/restore", async () => {
  const mine = await repo.createNote(identity, { title: "shared edits", visibility: "space_shared", content_json: body });
  const note = String(mine.id);
  const first = (await call({ action: "read", note })).note;
  const edit = (base: object, resolve = false) => push(note, {
    kind: "edit", base, resolve, length: 2, slots: { 1: block("b", "offline") },
  });
  await repo.updateNote(identity, note, { title: "renamed", content_json: { ...body, content: [block("a", "40"), body.content[1]] }, expect_version: 1 });
  await repo.updateNote({ spaceId: space, userId: other }, note, {
    content_json: { ...body, content: [block("a", "60"), body.content[1]] }, expect_version: 2,
  });
  expect((await call(edit(first.base, true))).result).toBe("conflict");
  const merged = await call(edit(first.base));
  expect(merged.result).toBe("applied");
  expect(merged.note.detail.title).toBe("renamed");
  expect(merged.note.detail.content_json.content).toEqual([block("a", "60"), block("b", "offline")]);
  await repo.rollbackNote(identity, note, 3, 4);
  const rolled = await call(edit(merged.note.base));
  expect(rolled.result).toBe("conflict");
  expect(rolled.note.base.generation).not.toBe(merged.note.base.generation);
  await repo.deleteNote(identity, note);
  await repo.updateNote(identity, note, { status: "active" });
  expect((await call(edit(rolled.note.base))).result).toBe("conflict");
});

it("separates body from organizer and file changes, including stale rename and reviewed heads", async () => {
  const note = randomUUID();
  const creation = push(note, { kind: "create", body, title: "metadata" });
  const { base } = (await call(creation)).note;
  expect((await call(creation)).replayAtHead).toBe(true);
  const folder = (await repo.createNoteCollection(identity, { name: "Independent" })).id;
  let head = (await call(push(note, { kind: "favorite", enabled: true, base }))).note;
  head = (await call(push(note, { kind: "place", folder, base: head.base }))).note;
  head = (await call(push(note, { kind: "upload", filename: "a", data: "YQ==", base: head.base }))).note;
  expect((await call(creation)).replayAtHead).toBe(false);
  const change = { kind: "edit", base, length: 2, slots: { 1: block("b", "local") } };
  expect((await call(push(note, { ...change, resolve: true }))).result).toBe("conflict");
  const result = await call(push(note, change));
  expect(result.result).toBe("applied");
  expect(result.note.favorite).toBe(true);
  expect(result.note.files).toHaveLength(1);
  expect(result.note.folders[String(folder)]).toBeTruthy();
  const rename = { kind: "rename", base: head.base, title: "new" };
  expect((await call(push(note, { ...rename, resolve: true }))).result).toBe("conflict");
  const renamed = await call(push(note, rename));
  expect(renamed.result).toBe("applied");
  expect(renamed.note.detail.plain_text).toContain("local");
  expect((await call(push(note, { ...change, base: result.note.base, slots: { 0: block("a", "55") } }))).result).toBe("applied");
});

it("preserves duplicate IDs only at their ancestor positions", async () => {
  const links = ["../relative", "ftp://example.org", "sms:123", "https://example.org/" + "x".repeat(8200)];
  const old = links.map((href) => ({
    ...block("dup", "x"), content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }],
  }));
  const legacy = { type: "doc", content: [...old, block("last", "original")] };
  const note = String((await repo.createNote(identity, { title: "old" })).id);
  // Duplicate IDs originated before online writes validated document structure.
  await db.pool.query("UPDATE notes SET content_json=$2 WHERE object_id=$1", [note, legacy]);
  const { base } = (await call({ action: "read", note })).note;
  const edit = (value: object) => push(note, { kind: "edit", base, slots: { 4: value }, length: 5 });
  await call(edit(block("dup", "more")), 422);
  await call(push(note, {
    kind: "edit", base, length: 5, slots: { 0: { ...old[0], attrs: { blockId: "last" } } },
  }), 422);
  const result = await call(edit(block("last", "changed")));
  expect(result.note.detail.content_json.content).toEqual([...old, block("last", "changed")]);
});

it("accepts editor links after insertions, removals, inline edits and initial block IDs", async () => {
  const links = ["guide", "../relative?q=1", "//example.org/resource", "#section", "ftp://example.org/file",
    "ftps://example.org/file", "sms:123", "https://example.org/" + "x".repeat(8200)];
  const paragraph = {
    type: "paragraph",
    content: links.map(href => ({ type: "text", text: href.slice(0, 20), marks: [{ type: "link", attrs: { href } }] })),
  };
  const legacy = { type: "doc", content: [{ type: "paragraph" }, paragraph] };
  const note = String((await repo.createNote(identity, { title: "legacy", content_json: legacy })).id);
  // Simulate a saved document from before IDs were required on top-level blocks.
  await db.pool.query("UPDATE notes SET content_json=$2 WHERE object_id=$1", [note, legacy]);
  const { base } = (await call({ action: "read", note })).note;
  const edited = {
    ...paragraph,
    attrs: { blockId: "assigned-in-editor" },
    content: [
      { type: "text", text: "edited prefix " },
      ...paragraph.content.map(node => ({ ...node, text: "edited " + node.text })),
      { type: "notePointer", attrs: { noteId: "invalid", preview: "discard" } },
    ],
  };
  const saved = (await call(push(note, {
    kind: "edit", base, length: 3, slots: { 0: block("new", "inserted"), 1: block("another", "inserted"), 2: edited },
  }))).note;
  const cleaned = { ...edited, content: [...edited.content.slice(0, -1), { type: "notePointer", attrs: {} }] };
  expect(saved.detail.content_json.content[2]).toEqual(cleaned);
  const removed = (await call(push(note, { kind: "edit", base: saved.base, length: 1, slots: { 0: cleaned } }))).note;
  expect(removed.detail.content_json.content).toEqual([cleaned]);
  expect((await call(push(randomUUID(), { kind: "create", title: "new links", body: legacy }))).result).toBe("applied");
});

it("keeps a reference to an annotation in an offline edit, by its id alone", async () => {
  const reference = { type: "readingExcerpt", attrs: { blockId: "quote", excerptId: randomUUID() } };
  const note = randomUUID();
  const { base } = (await call(push(note, { kind: "create", title: "read", body: { type: "doc", content: [block("a", "mine"), { ...reference, attrs: { ...reference.attrs, quote: "must not persist" } }] } }))).note;
  const saved = (await call(push(note, { kind: "edit", base, length: 2, slots: { 0: block("a", "edited") } }))).note;
  expect(saved.detail.content_json.content).toEqual([block("a", "edited"), reference]);
  await call(push(randomUUID(), { kind: "create", title: "nothing", body: { type: "doc", content: [{ type: "readingExcerpt", attrs: { blockId: "quote" } }] } }), 422);
});

it("rejects dangerous and control-character links and bounds the whole body", async () => {
  const document = (href: string) => ({ type: "doc", content: [{
    type: "paragraph", content: [{ type: "text", text: "link", marks: [{ type: "link", attrs: { href } }] }],
  }] });
  for (const href of [
    "javascript:alert(1)", "JaVa\tscript:alert(1)", "java\u00a0script:alert(1)", "\rhttps://example.org",
    "https://example.org/\u007f", "vbscript:example", "data:text/html,example", "file:///example",
    "https://example.org/" + "x".repeat(2_000_000),
  ]) {
    await call(push(randomUUID(), { kind: "create", title: "blocked link", body: document(href) }), 422);
  }
});

it("restores only into a folder of the original Project and refuses an invalid organizer folder", async () => {
  const note = randomUUID();
  const made = (await call(push(note, { kind: "create", body, title: "restore", project }))).note;
  await call(push(note, { kind: "place", folder: randomUUID(), base: made.base }), 404);
  const { base } = (await call(push(note, { kind: "status", status: "deleted", base: made.base }))).note;
  const personal = await repo.createNoteCollection(identity, { name: "outside" });
  const restore = (folder: unknown) => push(note, { kind: "status", status: "active", folder, base });
  await call(restore(personal.id), 422);
  await call(restore(randomUUID()), 404);
  const parent = await repo.ensureProjectNotesCollection(identity, project);
  const folder = await repo.createNoteCollection(identity, { name: "restore here", parent_id: parent.id });
  expect((await call(restore(folder.id))).note.detail.status).toBe("active");
});

it("keeps the restore status of an archived note in Trash across offline reads", async () => {
  const note = randomUUID();
  const made = (await call(push(note, { kind: "create", title: "archived first", body }))).note;
  const archived = (await call(push(note, { kind: "status", status: "archived", base: made.base }))).note;
  const trashed = (await call(push(note, { kind: "status", status: "deleted", base: archived.base }))).note;
  expect(trashed.detail).toMatchObject({ status: "deleted", archived_at: null, restore_status: "archived" });
  const downloaded = (await call({ action: "read", note })).note;
  expect(downloaded.detail.restore_status).toBe("archived");
  const restored = (await call(push(note, { kind: "status", status: downloaded.detail.restore_status, base: downloaded.base }))).note;
  expect(restored.detail.status).toBe("archived");
});

it("preserves enriched Notes when a client using the old body schema attempts to save", async () => {
  const original = await repo.createNote(identity, { title: "Rich compatibility", content_json: body });
  const rich = { type: "doc", content: [
    ...body.content,
    { type: "noteCallout", attrs: { tone: "warning" }, content: [block("nested", "Preserve this warning")] },
  ] };
  await repo.updateNote(identity, String(original.id), {
    expect_version: original.version, content_json: rich, content_schema_version: 2,
  });
  const loaded = await repo.getNote(identity, String(original.id));
  expect(loaded?.content_schema_version).toBe(2);
  await expect(repo.updateNote(identity, String(original.id), {
    expect_version: loaded?.version, content_json: body, content_schema_version: 1,
  })).rejects.toThrow(/Reload Rainver/);
  const saved = await repo.getNote(identity, String(original.id));
  expect(saved?.version).toBe(loaded?.version);
  expect(saved?.plain_text).toContain("Preserve this warning");
  await repo.updateNote(identity, String(original.id), { display_mode: "outline" });
  const outline = await repo.getNote(identity, String(original.id));
  expect(outline?.display_mode).toBe("outline");
  expect(outline?.version).toBe(saved?.version);
  expect(outline?.content_json).toEqual(saved?.content_json);
});
