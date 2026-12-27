import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { zipSync } from "fflate";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { openNoteZip, readNoteZip } from "../src/modules/archives/noteZip.js";
import { MAX_OPEN_INGESTS } from "../src/modules/files/admission.js";
import { storageUsage } from "../src/modules/files/admission.js";
import { applyNoteMarkdown, inspectNoteMarkdown, type NoteMarkdownResult } from "../src/modules/knowledge/noteMarkdownImport.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { readNoteMetadata } from "../src/modules/knowledge/noteMetadata.js";
import { createFileWorld, type FileWorld } from "./support/fileWorld.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename);
let world: FileWorld;
beforeAll(async () => { if (database.available) world = await createFileWorld(database, { modules: [knowledgeModule] }); });
afterAll(async () => { await world?.close(); });

const zipFile = (entries: Parameters<typeof zipSync>[0]) =>
  [{ name: "notes.zip", data: Buffer.from(zipSync(entries)) }];
const post = (path: string, payload: object) => world.app.inject({ method: "POST", url: "/api/v1" + path, payload });
const base = "/knowledge/notes/markdown";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==", "base64");
function preview(files: { name: string; data: Uint8Array }[], folderId: string | null = null) {
  const form = new FormData();
  form.append("folder_id", folderId ?? "");
  for (const file of files) form.append("file", new Blob([Uint8Array.from(file.data)]), file.name);
  return world.app.inject({ method: "POST", url: "/api/v1" + base + "/preview", payload: form });
}
const status = () => world.app.inject({ method: "GET", url: "/api/v1/me/notes/markdown/import" });
const setQuota = (bytes: number | null) => database.pool.query(
  `INSERT INTO file_storage_accounts (user_id, quota_bytes, updated_at) VALUES ($1, $2, now())
   ON CONFLICT (user_id) DO UPDATE SET quota_bytes=EXCLUDED.quota_bytes`, [world.owner, bytes]);
async function run(uploadId: string, import_changed = false) {
  const started = await post(base + "/import", { upload_id: uploadId, import_changed });
  expect(started.statusCode, started.body).toBe(202);
  return vi.waitFor(async () => {
    const response = await status();
    expect(response.json().run.state).toBe("finished");
    return { statusCode: response.statusCode, body: response.body, json: () => response.json().run };
  }, { timeout: 30_000, interval: 25 });
}

it("round trips a folder with Note properties, rich Markdown, attachment bytes and an inter-note link", async () => {
  const who = { spaceId: world.space, userId: world.owner };
  const repo = new PgKnowledgeRepository(database.pool);
  const folder = await repo.createNoteCollection(who, { name: "Incoming" });
  const text = [
    "---", "title: Reading Log", "type: Book", "tags: [research]", "properties:", "  Author: Ada", "---", "",
    "# Heading", "", "- [x] Done 📅 2026-12-26", "  - Nested item", "", "| A | B |", "| --- | --- |", "| 1 | 2 |", "",
    "Formula $x^2$.", "", "$$", "x+y", "$$", "", "> [!TIP]", "> Remember the result", "",
    "```rainver-details", "Details", "", "Inside the disclosure.", "```", "",
    "![Pixel](pixel.png)", "", "[Sibling](sibling.md)", "",
  ].join("\n");
  const files = zipFile({ "Batch/log.md": Buffer.from(text), "Batch/pixel.png": png,
    "Batch/sibling.md": Buffer.from("# Sibling\n\n[[Reading Log|A log]]"), "unused.txt": Buffer.from("unused") });
  const before = await preview(files, String(folder.id));
  expect(before.statusCode, before.body).toBe(200);
  expect(before.json().preview).toMatchObject({ new_notes: 2, attachments: 1, shared_folders: true, skipped: [{ path: "unused.txt" }] });
  expect((await database.pool.query("SELECT count(*)::int AS n FROM note_markdown_imports")).rows[0]?.n).toBe(0);
  const applied = await run(before.json().upload_id);
  expect(applied.statusCode, applied.body).toBe(200);
  const imported = applied.json().results.filter((row: { status: string }) => row.status === "imported");
  expect(imported, applied.body).toHaveLength(2);
  const original = imported.find((row: { path: string }) => row.path.endsWith("log.md")).note_id;
  const sibling = imported.find((row: { path: string }) => row.path.endsWith("sibling.md")).note_id;
  const source = await repo.getNote(who, original);
  expect(source).toMatchObject({ title: "Reading Log", version: 1 });
  expect((await database.pool.query("SELECT visibility FROM space_objects WHERE id=$1", [original])).rows[0]?.visibility).toBe("private");
  const sourceText = JSON.stringify(source?.content_json);
  for (const value of ["taskList", "2026-12-26", "table", "inlineMath", "blockMath", "noteCallout", "details", "image", sibling]) {
    expect(sourceText).toContain(value);
  }
  const meta = await readNoteMetadata(database.pool, who, original);
  expect(Object.values(meta.values).find(value => value.value === "Ada")?.local).toBe(false);
  expect(meta.tags).toContainEqual({ tag: "research", manual: true, from_body: false });
  const repeated = await run((await preview(files, String(folder.id))).json().upload_id);
  expect(repeated.json().results.filter((row: { status: string }) => row.status === "imported")).toHaveLength(0);

  const downloaded = await post("/me/notes/markdown/export", { folder: { id: folder.id, space_id: world.space } });
  expect(downloaded.statusCode, downloaded.body).toBe(200);
  expect(downloaded.headers["content-type"]).toContain("application/zip");
  const archive = await readNoteZip(downloaded.rawPayload);
  expect([...archive.keys()].some(path => path.startsWith("Incoming/Batch/") && path.endsWith(".md"))).toBe(true);
  const attachment = [...archive].find(([path]) => path.includes("/attachments/"))?.[1];
  expect(attachment).toEqual(png);

  const roundtrip = [{ name: "export.zip", data: downloaded.rawPayload }];
  const destination = await repo.createNoteCollection(who, { name: "Round trip" });
  const next = await preview(roundtrip, String(destination.id));
  expect(next.statusCode, next.body).toBe(200);
  const restored = await run(next.json().upload_id);
  expect(restored.statusCode, restored.body).toBe(200);
  const restoredRow = restored.json().results.find((row: { path: string; status: string }) => row.path.includes("Reading Log") && row.status === "imported");
  expect(restoredRow, restored.body).toBeTruthy();
  const restoredSibling = restored.json().results.find((row: { path: string }) => row.path.includes("sibling"));
  const normalize = (key: string, value: unknown) => {
    if (key === "blockId") return undefined;
    if (key === "fileId" || key === "noteId") return "<assigned>";
    return value;
  };
  const restoredBody = JSON.stringify((await repo.getNote(who, restoredRow.note_id))?.content_json, normalize);
  expect(JSON.parse(restoredBody.replaceAll(restoredSibling.note_id, sibling))).toEqual(JSON.parse(JSON.stringify(source?.content_json, normalize)));
  expect(Object.values((await readNoteMetadata(database.pool, who, restoredRow.note_id)).values)).toEqual(expect.arrayContaining([
    expect.objectContaining({ value: "Ada", local: false }),
  ]));
  world.as(world.member);
  expect((await post("/me/notes/markdown/export", { notes: [{ id: original, space_id: world.space }] })).statusCode).toBe(404);
  world.as(world.owner);
});

it("skips changed files by default, keeps copies on request, and leaves failed notes without file uses", async () => {
  const first = zipFile({ "revision.md": Buffer.from("Original") });
  const old = await preview(first);
  expect((await run(old.json().upload_id)).json().results[0]).toMatchObject({ status: "imported" });
  const next = zipFile({ "revision.md": Buffer.from("Changed and retained separately") });
  const newest = await preview(next);
  expect(newest.json().preview.changed_notes).toBe(1);
  expect((await run(newest.json().upload_id)).json().results[0]).toMatchObject({ status: "skipped" });
  expect((await run((await preview(next)).json().upload_id, true)).json().results[0]).toMatchObject({ status: "imported" });

  const invalid = zipFile({ "retry.md": Buffer.from("Valid body\n\n[Attachment](paper.txt)"),
    "paper.txt": Buffer.from("A referenced but uncommitted attachment") });
  const candidate = await preview(invalid);
  await database.pool.query(`CREATE FUNCTION test_reject_markdown_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN IF NEW.path='retry.md' THEN RAISE EXCEPTION 'test receipt failure'; END IF; RETURN NEW; END $$;
    CREATE TRIGGER test_reject_markdown_receipt BEFORE INSERT ON note_markdown_imports
      FOR EACH ROW EXECUTE FUNCTION test_reject_markdown_receipt();`);
  try {
    expect((await run(candidate.json().upload_id)).json().results[0]).toMatchObject({ status: "failed" });
    expect((await database.pool.query("SELECT 1 FROM note_markdown_imports WHERE path='retry.md'")).rowCount).toBe(0);
    expect((await database.pool.query("SELECT 1 FROM file_versions WHERE file_name='paper.txt'")).rowCount).toBe(0);
  } finally {
    await database.pool.query("DROP TRIGGER test_reject_markdown_receipt ON note_markdown_imports; DROP FUNCTION test_reject_markdown_receipt()");
  }
  expect((await run((await preview(invalid)).json().upload_id)).json().results[0]).toMatchObject({ status: "imported" });
});

it("refuses traversal, special files and excessive ZIP expansion without writing Notes", async () => {
  const arrays = [
    zipFile({ "../outside.md": Buffer.from("Blocked") }),
    zipFile({ "link.md": [Buffer.from("target"), { attrs: 0o120777 << 16, os: 3 }] }),
    zipFile({ "bomb.md": Buffer.alloc(2 * 1024 * 1024) }),
  ];
  for (const files of arrays) expect((await preview(files)).statusCode).toBe(422);
});

it("imports privately into a writable Project folder and exports it with its hierarchy", async () => {
  const who = { spaceId: world.space, userId: world.owner };
  const repo = new PgKnowledgeRepository(database.pool);
  await database.pool.query("UPDATE spaces SET type='personal' WHERE id=$1", [world.space]);
  const folder = await repo.ensureProjectNotesCollection(who, world.project);
  expect((await repo.myNotesOrganizer(who.userId)).folders).toContainEqual(expect.objectContaining({ id: folder.id, project_id: world.project }));
  const files = zipFile({ "Folder/private.md": Buffer.from("# Classified draft") });
  const pending = await preview(files, String(folder.id));
  expect(pending.statusCode, pending.body).toBe(200);
  const imported = await run(pending.json().upload_id);
  expect(imported.json().results[0], imported.body).toMatchObject({ status: "imported" });
  const id = imported.json().results[0].note_id;
  expect((await database.pool.query("SELECT visibility,primary_project_id FROM space_objects WHERE id=$1", [id])).rows[0])
    .toEqual({ visibility: "private", primary_project_id: world.project });
  const downloaded = await post("/me/notes/markdown/export", { folder: { id: folder.id, space_id: world.space } });
  expect(downloaded.statusCode, downloaded.body).toBe(200);
  expect([...await readNoteZip(downloaded.rawPayload)].map(([name]) => name)).toEqual([expect.stringMatching(/\/Folder\/private.*\.md$/)]);
});

it("keeps external links, resolves escaped local paths and exports zero-byte attachments", async () => {
  const files = zipFile({
    "topic.md": Buffer.from("---\ntitle: 2024\ntags: [123, 'Machine Learning', 'c++']\n---\n\n[External](https://en.wikipedia.org/wiki/notes/Music)\n\n[Sibling](C%23%20%25%20%3F.md)\n\n[Empty](a%23%20%25%20%3F.txt)"),
    "C# % ?.md": Buffer.from("Sibling content"),
    "a# % ?.txt": Buffer.alloc(0),
  });
  const viewed = await preview(files);
  expect(viewed.json().preview.notes).toContainEqual(expect.objectContaining({ path: "topic.md", title: "2024", attachments: 1,
    warnings: ["Unmatched tags are preserved as text"] }));
  world.as(world.member);
  expect((await status()).json().run).toBeNull();
  expect((await post(base + "/import", { upload_id: viewed.json().upload_id })).statusCode).toBe(410);
  world.as(world.owner);
  const result = (await run(viewed.json().upload_id)).json().results;
  expect(result).toHaveLength(2);
  expect(result, JSON.stringify(result)).toEqual([expect.objectContaining({ status: "imported" }), expect.objectContaining({ status: "imported" })]);
  const keys = result.map((row: { note_id: string }) => ({ id: row.note_id, space_id: world.space }));
  const downloaded = await post("/me/notes/markdown/export", { notes: keys });
  expect(downloaded.statusCode).toBe(200);
  const archive = await readNoteZip(downloaded.rawPayload);
  const text = [...archive].find(([path]) => path.startsWith("2024"))?.[1].toString();
  expect(text).toContain("https://en.wikipedia.org/wiki/notes/Music");
  expect(text).toContain("%23");
  expect(text).toContain("%25");
  expect(text).toContain("Machine Learning");
  expect([...archive].find(([path]) => path.endsWith(".txt"))?.[1]).toEqual(Buffer.alloc(0));
});

it("accepts a 2000-note preview and skips oversized and conflicting members individually", async () => {
  const entries = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`migration/${i}.md`, Buffer.from(`Note ${i}`)]));
  const files = zipFile({ ...entries, "migration/0.MD": Buffer.from("Conflicting case"),
    "too-long.markdown": Buffer.alloc(512 * 1024 + 1), "oversize.bin": [Buffer.alloc(6 * 1024 * 1024 + 1), { level: 0 }] });
  const pending = await preview(files);
  expect(pending.statusCode, pending.body.slice(0, 400)).toBe(200);
  expect(pending.json().preview).toMatchObject({ new_notes: 2000, skipped: expect.arrayContaining([
    { path: "migration/0.MD", reason: "Duplicate archive path (ignoring case)" },
    { path: "too-long.markdown", reason: "Markdown exceeds 512 KiB" },
    { path: "oversize.bin", reason: "Attachment exceeds 6 MiB" },
  ]) });
  const individualFiles = Array.from({ length: 2000 }, (_, index) => ({
    name: `batch-${index}.md`, data: Buffer.from(`Individual note ${index}`),
  }));
  const multipart = await preview(individualFiles);
  expect(multipart.statusCode, multipart.body.slice(0, 500)).toBe(200);
  expect(multipart.json().preview).toMatchObject({ new_notes: 2000, skipped: [] });
});

it("can import a replacement after the previous copy moves to Trash", async () => {
  const files = zipFile({ "trash.md": Buffer.from("Same content") });
  const first = (await run((await preview(files)).json().upload_id)).json().results[0];
  const who = { userId: world.owner, spaceId: world.space };
  const repo = new PgKnowledgeRepository(database.pool);
  await repo.deleteNote(who, first.note_id);
  const pending = await preview(files);
  expect(pending.json().preview.new_notes).toBe(1);
  const result = (await run(pending.json().upload_id)).json().results[0];
  expect(result.status).toBe("imported");
  expect(result.note_id).not.toBe(first.note_id);
});

it("counts shared attachment content once at preview and admission", async () => {
  const bytes = Buffer.from("One attachment charged once");
  const count = (await database.pool.query<{ used: string }>(`SELECT COALESCE(sum(byte_size),0) AS used FROM (
    SELECT min(b.byte_size) AS byte_size FROM file_versions v JOIN file_blobs b ON b.id=v.blob_id
    WHERE v.charged_user_id=$1 AND v.purged_at IS NULL AND b.verified_at IS NOT NULL GROUP BY b.sha256) content`, [world.owner])).rows[0]!;
  await database.pool.query("UPDATE file_storage_accounts SET quota_bytes=$2 WHERE user_id=$1", [world.owner, Number(count.used) + bytes.length]);
  try {
    const batch = zipFile({ "quota1.md": Buffer.from("[First](quota.txt)"), "quota2.md": Buffer.from("[Second](quota.txt)"), "quota.txt": bytes });
    const result = await preview(batch);
    expect(result.json().preview).toMatchObject({ attachments: 1, quota: { required: bytes.length, available: bytes.length } });
    const response = await run(result.json().upload_id);
    expect(response.json().results).toEqual([
      expect.objectContaining({ status: "imported", warnings: [] }), expect.objectContaining({ status: "imported", warnings: [] }),
    ]);
    const changed = await preview(zipFile({ "quota1.md": Buffer.from("Changed\n\n[First](different.txt)"),
      "different.txt": Buffer.from("There is no additional quota") }));
    expect(changed.json().preview).toMatchObject({ changed_notes: 1, attachments: 1, quota: { available: 0 } });
    expect(changed.json().preview.quota.required).toBeGreaterThan(0);
  } finally {
    await database.pool.query("UPDATE file_storage_accounts SET quota_bytes=NULL WHERE user_id=$1", [world.owner]);
  }
});

it("fails a whole note on attachment refusal, releases earlier reservations and allows retry", async () => {
  const files = zipFile({
    "quota-retry.md": Buffer.from("[first.txt](first.txt)\n\n[second.txt](second.txt)"),
    "first.txt": Buffer.from("Retry test first file"),
    "second.txt": Buffer.from("Retry test second file"),
  });
  const db = database.pool;
  const { usedBytes, reservedBytes } = await storageUsage(db, world.config, world.owner);
  await setQuota(usedBytes + reservedBytes + "Retry test first file".length);
  try {
    const previewed = await preview(files);
    expect(previewed.json().preview.notes[0]).toMatchObject({ status: "new", attachments: 2 });
    expect((await run(previewed.json().upload_id)).json().results).toEqual([
      { path: "quota-retry.md", status: "failed", reason: expect.stringContaining("second.txt") },
    ]);
    expect((await storageUsage(db, world.config, world.owner)).reservedBytes).toBe(reservedBytes);
    expect((await db.query("SELECT 1 FROM file_ingests WHERE user_id=$1 AND file_name='first.txt' AND state='cancelled'",
      [world.owner])).rowCount).toBe(1);
    expect((await db.query("SELECT 1 FROM note_markdown_imports WHERE path='quota-retry.md'")).rowCount).toBe(0);
    expect((await db.query("SELECT 1 FROM space_objects WHERE space_id=$1 AND title='quota-retry'", [world.space])).rowCount).toBe(0);
  } finally {
    await setQuota(null);
  }
  const retried = await preview(files);
  expect(retried.json().preview.notes[0]).toMatchObject({ status: "new", attachments: 2 });
  expect((await run(retried.json().upload_id)).json().results[0]).toMatchObject({ status: "imported" });
});

it("does not open a ZIP member for writing when storage admission is denied", async () => {
  const db = database.pool;
  const { config, owner: userId, space: spaceId } = world;
  const source = await openNoteZip(zipFile({
    "lazy.md": Buffer.from("[lazy.txt](lazy.txt)"),
    "lazy.txt": Buffer.from("Unopened on refusal"),
  })[0]!.data);
  const open = vi.spyOn(source.files.get("lazy.txt")!, "open");
  try {
    const batch = await inspectNoteMarkdown(db, config, { userId, spaceId }, null, source);
    expect(open).toHaveBeenCalledOnce();
    open.mockClear();
    const { usedBytes, reservedBytes } = await storageUsage(db, config, userId);
    await setQuota(usedBytes + reservedBytes);
    const results: NoteMarkdownResult[] = [];
    await applyNoteMarkdown(db, config, { userId, spaceId }, null, source, batch, false, result => results.push(result));
    expect(results).toEqual([{ path: "lazy.md", status: "failed", reason: expect.stringContaining("lazy.txt") }]);
    expect(open).not.toHaveBeenCalled();
  } finally {
    source.close();
    await setQuota(null);
  }
});

it("reports notes that would exceed the unfinished upload limit during preview", async () => {
  const attachments = Object.fromEntries(Array.from({ length: MAX_OPEN_INGESTS + 1 },
    (_, i) => [`limit-${i}.txt`, Buffer.from(String(i))]));
  const body = Object.keys(attachments).map(path => `[${path}](${path})`).join("\n\n");
  const overLimit = await preview(zipFile({ "limit.md": Buffer.from(body), ...attachments }));
  expect(overLimit.statusCode, overLimit.body).toBe(200);
  expect(overLimit.json().preview.notes).toEqual([]);
  expect(overLimit.json().preview.skipped).toContainEqual({
    path: "limit.md", reason: expect.stringContaining(`at most ${MAX_OPEN_INGESTS} distinct attachments`),
  });
  const sameContent = await preview(zipFile({ "limit.md": Buffer.from(body),
    ...attachments, "limit-0.txt": attachments["limit-1.txt"]! }));
  expect(sameContent.json().preview.notes[0]).toMatchObject({ path: "limit.md", attachments: MAX_OPEN_INGESTS + 1 });
});

it("previews and imports wiki image embeds in a heading and a details summary", async () => {
  const files = zipFile({
    "heading-media.md": Buffer.from("# ![[heading.png]]\n\n```rainver-details\n图 ![[summary.png]]\n\n正文\n```\n\n# ![[missing.png]]"),
    "heading.png": png, "summary.png": png,
  });
  const pending = await preview(files);
  expect(pending.statusCode, pending.body).toBe(200);
  const warnings = ["Unresolved or ambiguous wiki attachment: [[missing.png]]"];
  expect(pending.json().preview.notes).toEqual([expect.objectContaining({ status: "new", attachments: 2, warnings })]);
  const invalid = await post(base + "/preview", {});
  expect(invalid.statusCode).toBe(415);
  expect((await status()).json().run.upload_id).toBe(pending.json().upload_id);
  const result = (await run(pending.json().upload_id)).json().results[0];
  expect(result).toMatchObject({ status: "imported", warnings });
  const note = await new PgKnowledgeRepository(database.pool).getNote({ spaceId: world.space, userId: world.owner }, result.note_id);
  expect(note?.content_json).toMatchObject({ content: [
    { type: "heading", content: [{ type: "text", text: "heading.png" }] },
    { type: "image", attrs: { alt: "heading.png" } },
    { type: "details", content: [
      { type: "detailsSummary", content: [{ type: "text", text: "图 " }] },
      { type: "detailsContent", content: [{ type: "image", attrs: { alt: "summary.png" } }, { type: "paragraph" }] },
    ] },
    { type: "heading", content: [{ type: "text", text: "![[missing.png]]" }] },
  ] });
});

it("measures view, tag and to-do reads over 5000 real PostgreSQL Notes", async () => {
  const scope = [world.space, world.owner];
  await database.pool.query(`INSERT INTO space_objects(id,space_id,object_type,title,visibility,owner_user_id,created_at,updated_at)
    SELECT 'markdown-bench-'||i,$1,'note','Markdown benchmark '||i,'private',$2,now(),now() FROM generate_series(1,5000) i`, scope);
  await database.pool.query(`INSERT INTO notes(object_id,space_id,status,content_format,content_schema_version,indexed_version)
    SELECT id,space_id,'active','prosemirror_json',1,1 FROM space_objects WHERE space_id=$1 AND id LIKE 'markdown-bench-%'`, [world.space]);
  await database.pool.query(`INSERT INTO note_tags(space_id,note_id,tag,manual)
    SELECT space_id,object_id,'md-bench-'||(substring(object_id,16)::integer % 60),true
    FROM notes WHERE space_id=$1 AND object_id LIKE 'markdown-bench-%'`, [world.space]);
  await database.pool.query(`INSERT INTO note_todos(space_id,note_id,block_id,label,checked,due_on)
    SELECT space_id,object_id,'check','Benchmark task',false,'2026-12-26'
    FROM notes WHERE space_id=$1 AND object_id LIKE 'markdown-bench-%'`, [world.space]);
  await database.pool.query("ANALYZE space_objects; ANALYZE notes; ANALYZE note_tags; ANALYZE note_todos");
  const queries = {
    view: "/note-views/rows?mode=list&q=Markdown+benchmark&limit=120",
    tags: "/note-tags?q=md-bench-&page=true",
    todos: "/note-todos?today=2026-12-26&status=open&due=today&limit=120",
  };
  for (const [name, query] of Object.entries(queries)) {
    const timings = [];
    for (let i = 0; i < 6; i++) {
      const time = performance.now();
      const response = await world.app.inject({ method: "GET", url: "/api/v1/me" + query + "&space_id=" + world.space });
      timings.push(performance.now() - time);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().items).toHaveLength(name === "tags" ? 30 : 120);
    }
    console.log(`5000 Notes, ${name}: ${timings.map(ms => ms.toFixed(1)).join(", ")} ms`);
  }
  const exported = await post("/me/notes/markdown/export", { space_id: world.space, view: { mode: "list", q: "Markdown benchmark" } });
  expect(exported.statusCode).toBe(422);
  expect(exported.body).toContain("2000");
});

it("reports surplus front matter and preserves it in the imported note", async () => {
  const properties = Array.from({ length: 66 }, (_, i) => `  Field ${i}: Value ${i}`).join("\n");
  const archive = zipFile({ "surplus.md": Buffer.from(`---\nproperties:\n${properties}\n---\n\nText after front matter`) });
  const pending = await preview(archive);
  expect(pending.json().preview.notes[0]).toMatchObject({ warnings: ["Properties beyond the first 64 are preserved as text"] });
  const result = (await run(pending.json().upload_id)).json().results[0];
  expect(result).toMatchObject({ status: "imported", warnings: ["Properties beyond the first 64 are preserved as text"] });
  const repo = new PgKnowledgeRepository(database.pool);
  expect((await repo.getNote({ userId: world.owner, spaceId: world.space }, result.note_id))?.plain_text).toContain('Field 65: "Value 65"');
});

it("refuses a single-note export whose attachments exceed 24 MiB", async () => {
  const attachments = Object.fromEntries(Array.from({ length: 5 }, (_, i) =>
    [`large-${i}.bin`, [Buffer.alloc(5 * 1024 * 1024, i), { level: 0 as const }] as [Buffer, { level: 0 }]]));
  const archive = zipFile({ ...attachments, "large.md": Buffer.from(Object.keys(attachments)
    .map(path => `[Attachment](${path})`).join("\n\n")) });
  const pending = await preview(archive);
  expect(pending.json().preview.notes[0].attachments).toBe(5);
  const result = (await run(pending.json().upload_id)).json().results[0];
  expect(result).toMatchObject({ status: "imported", warnings: [] });
  const response = await post("/me/notes/markdown/export", { notes: [{ id: result.note_id, space_id: world.space }] });
  expect(response.statusCode, response.body.slice(0, 500)).toBe(422);
  expect(response.body).toContain("attachments exceed 24 MiB");
});

it("exports any depth, with each folder's home under the folder's name, and knows the homes again on import", async () => {
  await database.pool.query("UPDATE spaces SET type='personal' WHERE id=$1", [world.space]);
  const who = { spaceId: world.space, userId: world.owner };
  const repo = new PgKnowledgeRepository(database.pool);
  const body = { type: "doc", content: [{ type: "paragraph" }] };
  const top = String((await repo.createNoteCollection(who, { name: "Deep" })).id);
  await repo.createNote(who, { title: "Deep", visibility: "private", collection_id: top, folder_home: true, content_json: body });
  let parent = top;
  for (let level = 1; level <= 120; level++) parent = String((await repo.createNoteCollection(who, { name: "Level " + level, parent_id: parent })).id);
  await repo.createNote(who, { title: "At the bottom", visibility: "private", collection_id: parent, content_json: body });
  const downloaded = await post("/me/notes/markdown/export", { folder: { id: top, space_id: world.space } });
  expect(downloaded.statusCode, downloaded.body.slice(0, 200)).toBe(200);
  const archive = await readNoteZip(downloaded.rawPayload);
  const paths = [...archive.keys()];
  expect(paths).toContain("Deep/Deep.md");
  const bottom = paths.find(path => path.includes("At the bottom"))!;
  expect(bottom.length).toBeLessThan(512);
  expect(bottom).toMatch(/^Deep\/Level \d+-/);
  expect(archive.get("rainver-export-report.txt")!.toString()).toContain("too deep or too long");

  const destination = String((await repo.createNoteCollection(who, { name: "Again" })).id);
  const nested = Array.from({ length: 30 }, (_, level) => "Folder with a longer name " + level).join("/");
  const pending = await preview(zipFile({ "Deep/Deep.md": archive.get("Deep/Deep.md")!, "Deep/Other.md": Buffer.from("Other"),
    [nested + "/End.md"]: Buffer.from("The end") }), destination);
  expect(pending.json().preview, pending.body).toMatchObject({ new_notes: 3, skipped: [] });
  const imported = await run(pending.json().upload_id);
  expect(imported.json().results.every((row: { status: string }) => row.status === "imported"), imported.body).toBe(true);
  const { folders } = await repo.myNotesOrganizer(who.userId);
  const folder = folders.find(row => row.parent_id === destination && row.name === "Deep")!;
  expect(folder.home_note_id).toBe(imported.json().results.find((row: { path: string }) => row.path === "Deep/Deep.md").note_id);
  // In a shared Space an imported, so private, note does not become the home of a folder others already use.
  await database.pool.query("UPDATE spaces SET type='team' WHERE id=$1", [world.space]);
  const shared = String((await repo.createNoteCollection(who, { name: "Shared" })).id);
  await repo.createNoteCollection(who, { name: "Used", parent_id: shared });
  const beside = await preview(zipFile({ "Used/Used.md": Buffer.from("Mine"), "New/a.md": Buffer.from("A"), "New/New.md": Buffer.from("Its home") }), shared);
  const added = await run(beside.json().upload_id);
  expect(added.json().results.find((row: { path: string }) => row.path === "Used/Used.md").warnings[0]).toContain("ordinary note");
  const homes = await repo.listNoteCollections(who, true);
  expect(homes.filter(row => row.parent_id === shared).map(row => [row.name, Boolean(row.home_note_id)]).sort()).toEqual([["New", true], ["Used", false]]);
  await database.pool.query("UPDATE spaces SET type='personal' WHERE id=$1", [world.space]);
  const again = await preview(zipFile({ [nested + "/End.md"]: Buffer.from("The end") }), destination);
  expect(again.json().preview.new_notes).toBe(0);
});
