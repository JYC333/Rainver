import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { keepNoteAttachmentUses, recycleAbandonedNoteFiles } from "../src/modules/files/noteUses.js";
import { withQueryableTransaction } from "../src/modules/routeUtils/common.js";
import { knowledgeModule } from "../src/modules/knowledge/index.js";
import { PgKnowledgeRepository } from "../src/modules/knowledge/repository.js";
import { createFileWorld, type FileWorld } from "./support/fileWorld.js";
import { useTestDatabase } from "./support/testDatabase.js";

const database = useTestDatabase(import.meta.filename);
let world: FileWorld | undefined;

beforeEach(async () => {
  if (database.available) world = await createFileWorld(database, { modules: [knowledgeModule] });
});

afterEach(async () => {
  await world?.close();
  world = undefined;
});

it("stores one file per upload key and serves retained attachments through the Note's current access", async () => {
  const files = world!;
  const repo = new PgKnowledgeRepository(database.pool);
  const identity = { spaceId: files.space, userId: files.owner };
  const note = await repo.createNote(identity, { title: "Attachment verification", visibility: "space_shared" });
  const url = `/api/v1/knowledge/notes/${note.id}/attachments`;
  const id = randomUUID();
  const name = "agenda.txt";
  const bytes = Buffer.from("The meeting agenda starts here.");
  const upload = async (body: Buffer) => files.app.inject({
    method: "POST", url,
    payload: { id, name, data: body.toString("base64") },
  });
  const initial = await upload(bytes);
  expect(initial.statusCode, initial.body).toBe(200);
  expect(initial.json()).toEqual({ id, name, size: bytes.length, image: false });
  expect((await upload(bytes)).json()).toEqual(initial.json());
  expect((await upload(Buffer.from(bytes.toString().replace("starts", "pauses")))).statusCode).toBe(409);
  files.as(files.member);
  expect((await files.app.inject({ url: `${url}/${id}` })).statusCode).toBe(404);

  files.as(files.owner);
  const saved = await repo.updateNote(identity, String(note.id), {
    expect_version: note.version, content_schema_version: 2,
    content_json: { type: "doc", content: [{ type: "noteAttachment", attrs: {
      fileId: id, name, size: bytes.length, noteId: note.id, spaceId: files.space,
    } }] },
  });
  files.as(files.member);
  const shared = await files.app.inject({ url: `${url}/${id}` });
  expect(shared.statusCode, shared.body).toBe(200);
  expect(shared.rawPayload).toEqual(bytes);
  expect(shared.headers["content-disposition"]).toContain("attachment");
  const cached = await files.app.inject({ url: `${url}/${id}`, headers: { "if-none-match": shared.headers.etag! } });
  expect(cached.statusCode, cached.body).toBe(304);
  expect(cached.rawPayload).toHaveLength(0);

  await repo.updateNote(identity, String(note.id), {
    expect_version: saved.version, content_schema_version: 2,
    content_json: { type: "doc", content: [{ type: "paragraph" }] },
  });
  expect((await files.app.inject({ url: `${url}/${id}` })).statusCode).toBe(200);
  const audit = await database.pool.query(
    "SELECT 1 FROM content_access_logs WHERE resource_id=$1 AND viewer_user_id=$2 AND access_type='note_attachment_read'",
    [note.id, files.member],
  );
  expect(audit.rows).toHaveLength(1);
  await database.pool.query("UPDATE space_objects SET visibility='private' WHERE id=$1", [note.id]);
  expect((await files.app.inject({ url: `${url}/${id}`, headers: { "if-none-match": shared.headers.etag! } })).statusCode).toBe(404);
});

it("rejects a reused upload ID and recycles abandoned, unreferenced uploads", async () => {
  const files = world!;
  const repo = new PgKnowledgeRepository(database.pool);
  const identity = { spaceId: files.space, userId: files.owner };
  const first = await repo.createNote(identity, { title: "First" });
  const second = await repo.createNote(identity, { title: "Second" });
  const id = randomUUID();
  const payload = { id, name: "draft.txt", data: Buffer.from("unused attachment").toString("base64") };
  const upload = (note: unknown) => files.app.inject({ method: "POST", url: `/api/v1/knowledge/notes/${note}/attachments`, payload });
  expect((await upload(first.id)).statusCode).toBe(200);
  expect((await upload(second.id)).statusCode).toBe(409);

  await database.pool.query("UPDATE file_uses SET created_at=now()-interval '2 days' WHERE id=$1", [id]);
  await recycleAbandonedNoteFiles(database.pool);
  expect((await files.app.inject({ url: `/api/v1/knowledge/notes/${first.id}/attachments/${id}` })).statusCode).toBe(200);
  await database.pool.query("UPDATE file_uses SET created_at=now()-interval '31 days' WHERE id=$1", [id]);
  await recycleAbandonedNoteFiles(database.pool);
  const recycled = (await database.pool.query<{ file_id: string; removed: boolean; due: boolean }>(
    `SELECT u.file_id, u.removed_at IS NOT NULL AS removed, f.purge_after IS NOT NULL AS due
     FROM file_uses u JOIN files f ON f.id=u.file_id WHERE u.id=$1`, [id],
  )).rows[0]!;
  expect(recycled).toMatchObject({ removed: true, due: true });
  await database.pool.query("UPDATE files SET purge_after=now()-interval '1 hour' WHERE id=$1", [recycled.file_id]);
  const { purgeDueFiles } = await import("../src/modules/files/removals.js");
  expect(await purgeDueFiles(database.pool)).toMatchObject({ purged: 1, failures: [] });
  expect((await database.pool.query("SELECT 1 FROM file_versions WHERE file_id=$1 AND purged_at IS NULL", [recycled.file_id])).rows).toHaveLength(0);
});


it("restores an unfinished upload on save, but never restores foreign, explicitly removed or purged uploads", async () => {
  const files = world!;
  const repo = new PgKnowledgeRepository(database.pool);
  const identity = { spaceId: files.space, userId: files.owner };
  const note = await repo.createNote(identity, { title: "Offline work", visibility: "space_shared" });
  const noteId = String(note.id);
  const url = `/api/v1/knowledge/notes/${noteId}/attachments`;
  const name = "draft.txt";
  const bytes = Buffer.from("Retained through offline editing");
  const upload = async () => {
    const id = randomUUID();
    const result = await files.app.inject({ method: "POST", url, payload: { id, name, data: bytes.toString("base64") } });
    expect(result.statusCode, result.body).toBe(200);
    return id;
  };
  const save = (ids: string[], expect_version: number, title = "Offline work") => files.act("knowledge.note.update", {
    note_id: noteId, changes: { title, expect_version, content_schema_version: 2, content_json: {
      type: "doc", content: ids.map(fileId => ({ type: "noteAttachment",
        attrs: { fileId, noteId, spaceId: files.space, name, size: bytes.length } })),
    } },
  });
  const abandoned = await upload(), removed = await upload(), expired = await upload();
  await database.pool.query("UPDATE file_uses SET created_at=now()-interval '31 days' WHERE id=ANY($1::varchar[])", [[abandoned, removed, expired]]);
  await recycleAbandonedNoteFiles(database.pool);
  for (const id of [abandoned, removed, expired]) expect((await files.app.inject({ url: `${url}/${id}` })).statusCode).toBe(404);
  const recover = (space: string, target: string, user: string) => withQueryableTransaction(database.pool,
    tx => keepNoteAttachmentUses(tx, space, target, user, [abandoned]));
  for (const [space, target, user] of [[files.space, noteId, files.member], [files.space, randomUUID(), files.owner],
    [randomUUID(), noteId, files.owner]] as const) {
    await expect(recover(space, target, user)).rejects.toMatchObject({ statusCode: 422 });
  }
  await database.pool.query(`UPDATE files SET trashed_by_user_id=$2 WHERE id=(SELECT file_id FROM file_uses WHERE id=$1)`, [removed, files.owner]);
  await database.pool.query(`UPDATE files SET purge_after=now()-interval '1 hour' WHERE id=(SELECT file_id FROM file_uses WHERE id=$1)`, [expired]);
  const { purgeDueFiles } = await import("../src/modules/files/removals.js");
  expect(await purgeDueFiles(database.pool)).toMatchObject({ purged: 1, failures: [] });
  for (const id of [removed, expired]) {
    expect(await save([abandoned, id], 1, "Rejected title")).toMatchObject({
      status: 422, error: { metadata: { code: "note_attachment_unavailable" } },
    });
    expect((await files.app.inject({ url: `${url}/${abandoned}` })).statusCode).toBe(404);
    expect(await repo.getNote(identity, noteId)).toMatchObject({ version: 1, title: "Offline work" });
  }
  expect(await save([abandoned], 1)).toMatchObject({ status: 200, data: { version: 2 } });
  files.as(files.member);
  const restored = await files.app.inject({ url: `${url}/${abandoned}` });
  expect(restored.statusCode, restored.body).toBe(200);
  expect(restored.rawPayload).toEqual(bytes);
  // A cited file that is later trashed or purged stays missing, but the Note can still be edited.
  files.as(files.owner);
  await database.pool.query("UPDATE file_uses SET removed_at=now(), removed_by_user_id=$2 WHERE id=$1", [abandoned, files.owner]);
  await database.pool.query(`UPDATE files SET trashed_at=now(), trashed_by_user_id=$2, purge_after=now()-interval '1 hour'
    WHERE id=(SELECT file_id FROM file_uses WHERE id=$1)`, [abandoned, files.owner]);
  expect(await save([abandoned], 2, "After trash")).toMatchObject({ status: 200, data: { version: 3 } });
  expect(await purgeDueFiles(database.pool)).toMatchObject({ purged: 1, failures: [] });
  expect(await save([abandoned], 3, "After purge")).toMatchObject({ status: 200, data: { version: 4 } });
  expect((await files.app.inject({ url: `${url}/${abandoned}` })).statusCode).toBe(404);
});

it("rejects a non-document body on create and update and saves a doc with no content", async () => {
  const files = world!;
  const note = await files.act("knowledge.note.create", { title: "Body input", primary_project_id: files.project, content_json: { type: "paragraph" } });
  expect(note).toMatchObject({ status: 422, error: { metadata: { code: "note_body_invalid" } } });
  const created = await files.act("knowledge.note.create", { title: "Empty doc", primary_project_id: files.project, content_json: { type: "doc" } });
  expect(created).toMatchObject({ status: 201, data: { version: 1 } });
  const note_id = created.data.id;
  const repo = new PgKnowledgeRepository(database.pool);
  const identity = { spaceId: files.space, userId: files.owner };
  expect(await repo.getNote(identity, note_id)).toMatchObject({ content_json: { type: "doc", content: [] } });
  expect(await files.act("knowledge.note.update", { note_id, changes: { content_json: { type: "paragraph" }, expect_version: 1 } }))
    .toMatchObject({ status: 422, error: { metadata: { code: "note_body_invalid" } } });
  expect(await files.act("knowledge.note.update", { note_id, changes: { content_json: { type: "doc" }, expect_version: 1 } }))
    .toMatchObject({ status: 200, data: { version: 2 } });
});
