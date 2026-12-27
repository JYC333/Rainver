import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { MyNotesPlaceSchema, NoteMetadataInput, NoteTag, NoteTypeInput, NoteViewDefinition } from "@rainver/protocol";
import { z } from "zod";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import { dbPool, HttpError, jsonBody, params, query, resolveIdentity, resolvePerson, sendRouteError, withQueryableTransaction } from "../routeUtils/common.js";
import { changeNoteMetadata, readNoteMetadata, renameNoteTags } from "./noteMetadata.js";
import { normalizeNoteTag } from "./noteBodyIndex.js";
import { findNoteType, listNoteTypes, saveNoteType } from "./noteTypes.js";
import { readNoteTagPage, readNoteTodos, readNoteView } from "./noteViewReads.js";
import { PgKnowledgeRepository } from "./repository.js";

function input<T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new HttpError(422, parsed.error.issues[0]?.message ?? "Invalid request");
  return parsed.data;
}
const name = z.string().trim().min(1).max(120);
const pageSize = z.coerce.number().int().min(1).max(2000).optional();
const offset = z.coerce.number().int().min(0).max(1_000_000).default(0);
const id = z.string().min(1).max(36);
/** The place the workbench is focused on: its tags and to-dos stay within it. */
const places = { project: id.optional(), folder: id.optional(), personal_folder: id.optional() };
const within = ({ project, folder, personal_folder }: { project?: string; folder?: string; personal_folder?: string }) =>
  project || folder || personal_folder ? input(MyNotesPlaceSchema, { project, folder, personal_folder }) : undefined;

export function registerNoteMetadataRoutes(app: FastifyInstance, context: ModuleContext) {
  const config = context.config;
  const space = (run: (request: FastifyRequest, identity: { userId: string; spaceId: string }) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "private, no-store");
      const identity = await resolveIdentity(config, request, reply);
      if (!identity) return reply;
      try { return reply.send(await run(request, identity)); }
      catch (error) { return sendRouteError(reply, error); }
    };
  const person = (run: (request: FastifyRequest, userId: string) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header("cache-control", "private, no-store");
      const identity = await resolvePerson(config, request, reply);
      if (!identity) return reply;
      try { return reply.send(await run(request, identity.userId)); }
      catch (error) { return sendRouteError(reply, error); }
    };

  app.get("/api/v1/knowledge/note-types", space(async (_request, identity) => listNoteTypes(dbPool(config), identity)));
  app.post("/api/v1/knowledge/note-types", { bodyLimit: 400_000 }, space(async (request, identity) =>
    saveNoteType(dbPool(config), identity, null, input(NoteTypeInput, jsonBody(request)))));
  app.put("/api/v1/knowledge/note-types/:typeId", { bodyLimit: 400_000 }, space(async (request, identity) =>
    saveNoteType(dbPool(config), identity, params(request).typeId!, input(NoteTypeInput, jsonBody(request)))));
  app.post("/api/v1/knowledge/note-types/:typeId/copy", space(async (request, identity) => {
    const target = input(z.object({ space_id: id }).strict(), jsonBody(request));
    const db = dbPool(config);
    const source = await findNoteType(db, identity.spaceId, params(request).typeId!);
    if (!source) throw new HttpError(404, "Note type not found");
    return saveNoteType(db, { ...identity, spaceId: target.space_id }, null, { ...source, active: true });
  }));

  app.get("/api/v1/knowledge/notes/:noteId/metadata", space(async (request, identity) =>
    readNoteMetadata(dbPool(config), identity, params(request).noteId!)));
  app.patch("/api/v1/knowledge/notes/:noteId/metadata", { bodyLimit: 16_384 }, space(async (request, identity) =>
    changeNoteMetadata(dbPool(config), identity, params(request).noteId!, input(NoteMetadataInput, jsonBody(request)))));
  app.get("/api/v1/knowledge/notes/:noteId/metadata/history", space(async (request, identity) => {
    const db = dbPool(config), noteId = params(request).noteId!;
    const note = await new PgKnowledgeRepository(db).getNote(identity, noteId, { editor: "project", logRead: false, withoutBody: true });
    if (note?.can_read_content !== true) throw new HttpError(404, "Note not found");
    const start = input(offset, query(request).offset);
    return (await db.query(`WITH snapshots AS (
      SELECT revision,created_at,snapshot,lag(snapshot) OVER (ORDER BY revision) AS previous
      FROM note_metadata_history WHERE space_id=$1 AND note_id=$2
    ) SELECT revision,created_at,snapshot->>'type_id' AS type_id,
      snapshot->'type_id' IS DISTINCT FROM previous->'type_id' AS type_changed,
      snapshot->'tags' IS DISTINCT FROM previous->'tags' AS tags_changed,
      ARRAY(SELECT COALESCE(snapshot->'values'->k,previous->'values'->k)->'definition'->>'label'
        FROM jsonb_object_keys(COALESCE(snapshot->'values','{}') || COALESCE(previous->'values','{}')) AS keys(k)
        WHERE ((snapshot->'values'->k) - 'revision') IS DISTINCT FROM ((previous->'values'->k) - 'revision')
        ORDER BY k) AS changed_properties
      FROM snapshots ORDER BY revision DESC LIMIT 30 OFFSET $3`, [identity.spaceId, noteId, start])).rows;
  }));

  app.get("/api/v1/me/note-views/rows", person(async (request, userId) => {
    const { space_id, offset: start, limit, ...filters } = query(request);
    return readNoteView(dbPool(config), userId, input(id.optional(), space_id) ?? null,
      input(NoteViewDefinition, filters), input(offset, start), input(pageSize, limit));
  }));
  app.get("/api/v1/me/note-views", person(async (_request, userId) =>
    (await dbPool(config).query("SELECT name,definition FROM saved_note_views WHERE user_id=$1 ORDER BY name LIMIT 100", [userId])).rows));
  app.put("/api/v1/me/note-views", { bodyLimit: 8192 }, person(async (request, userId) => {
    const body = input(z.object({ name, definition: NoteViewDefinition }).strict(), jsonBody(request));
    await withQueryableTransaction(dbPool(config), async db => {
      await db.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [userId]);
      const result = await db.query(`INSERT INTO saved_note_views(user_id,name,definition)
        SELECT $1::varchar,$2::varchar,$3::jsonb WHERE EXISTS (SELECT 1 FROM saved_note_views WHERE user_id=$1 AND name=$2)
          OR (SELECT count(*) FROM saved_note_views WHERE user_id=$1)<100
        ON CONFLICT(user_id,name) DO UPDATE SET definition=excluded.definition`, [userId, body.name, JSON.stringify(body.definition)]);
      if (!result.rowCount) throw new HttpError(422, "You can save up to 100 Note views");
    });
    return body;
  }));
  app.delete("/api/v1/me/note-views", person(async (request, userId) => ({
    deleted: Boolean((await dbPool(config).query("DELETE FROM saved_note_views WHERE user_id=$1 AND name=$2", [userId, input(name, query(request).name)])).rowCount),
  })));
  app.get("/api/v1/me/note-tags", person(async (request, userId) => {
    const q = input(z.object({ space_id: id.optional(), q: z.string().max(100).default(""), after: NoteTag.optional(), page: z.literal("true").optional(), ...places }).strict(), query(request));
    const result = await readNoteTagPage(dbPool(config), userId, q.space_id ?? null, q.q, q.after, within(q));
    return q.page ? result : result.items;
  }));
  app.post("/api/v1/knowledge/note-tags/rename", { bodyLimit: 4096 }, space(async (request, identity) => {
    const body = input(z.object({ from: NoteTag, to: NoteTag, after_id: id.optional() }).strict(), jsonBody(request));
    return renameNoteTags(dbPool(config), identity, normalizeNoteTag(body.from), normalizeNoteTag(body.to), body.after_id ?? "");
  }));
  app.get("/api/v1/me/note-todos", person(async (request, userId) => {
    const { space_id, offset: start, limit, ...filters } = query(request);
    const { due, status, today, note_id, ...place } = input(z.object({ due: z.string().optional(), status: z.string().optional(),
      today: z.string(), note_id: id.optional(), ...places }).strict(), filters);
    return readNoteTodos(dbPool(config), { userId }, input(id.optional(), space_id) ?? null, {
      due, status, today, note_id, within: within(place),
      offset: input(offset, start), pageSize: input(pageSize, limit),
    });
  }));
}
