import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ModuleContext } from "../../gateway/routeRegistry.js";
import {
  addOriginalUse, authorizeFileUse, discardOriginal, fileUseSites, placeOriginal, serveFile, storeOriginal,
  type FileReader, type FileUseSite,
} from "../files/index.js";
import { recordDetailRead } from "../contentAccess/audit.js";
import { canWriteProject, projectReaderIds } from "../projects/access.js";
import { dbPool, HttpError, jsonBody, params, resolveIdentity, sendRouteError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import { PgKnowledgeRepository } from "./repository.js";

const maxBytes = 6 * 1024 * 1024;
const uid = /^[a-z0-9_-]{1,36}$/i;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const route = "/knowledge/notes/:noteId/attachments";
const raster = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

type Use = { id: string; note_id: string; added_by_user_id: string | null; version_id: string; name: string; media_type: string; size: string; note_referenced_at: string | null; sha256: string | null };
const wire = (row: Use) => ({ id: row.id, name: row.name, size: Number(row.size), image: raster.has(row.media_type) });

async function attachment(db: Queryable, spaceId: string, id: string): Promise<Use | null> {
  return (await db.query<Use>(
    `SELECT u.id, u.note_id, u.added_by_user_id, v.id AS version_id, v.file_name AS name, b.media_type, b.byte_size AS size, u.note_referenced_at, b.sha256
       FROM file_uses u
       JOIN file_versions v ON v.file_id=u.file_id AND v.ordinal=u.first_ordinal AND v.purged_at IS NULL
       JOIN file_blobs b ON b.id=v.blob_id
      WHERE u.id=$1 AND u.space_id=$2 AND u.use_kind='note_attachment' AND u.removed_at IS NULL`,
    [id, spaceId],
  )).rows[0] ?? null;
}

function openPath(space: string, note: string, file: string) {
  return `/api/v1/knowledge/notes/${encodeURIComponent(note)}/attachments/${encodeURIComponent(file)}?space_id=${encodeURIComponent(space)}`;
}

async function readGrant(db: Queryable, reader: FileReader, id: string, versionId: string) {
  const use = await attachment(db, reader.spaceId, id);
  if (!use || use.version_id !== versionId) return null;
  const note = await new PgKnowledgeRepository(db).getNote(reader, use.note_id,
    { logRead: false, editor: reader.includeOversight ? "project" : "personal", withoutBody: true });
  if (!note?.can_read_content || note.status === "deleted") return null;
  if (use.added_by_user_id !== reader.userId && !use.note_referenced_at) return null;
  return {
    title: use.name, visibility: String(note.visibility), access_level: String(note.access_level ?? "full"),
    open_path: openPath(reader.spaceId, use.note_id, id),
  };
}

const site: FileUseSite = {
  kind: "note_attachment",
  authorizeRead: (db, reader, id, version) => readGrant(db, reader, id, version.versionId),
  async readLockRefs(db, id) {
    const { rows } = await db.query<{ note_id: string }>("SELECT note_id FROM file_uses WHERE id=$1 AND use_kind='note_attachment'", [id]);
    return rows.map(row => ({ object_type: "space_object", object_id: row.note_id }));
  },
  async describe(db, reader, shown) {
    const result = [];
    for (const item of shown) {
      const grant = await readGrant(db, reader, item.endpointId, item.versionId);
      if (grant) result.push({ ...item, ...grant });
    }
    return result;
  },
  // Note uploads have one immutable place. A new version or a shared Project
  // placement goes through a different file use and its own admission.
  uncoveredReaders: (db, spaceId, _id, _version, projectId) => projectReaderIds(db, spaceId, projectId),
  async sharedForGood() { return []; },
  async newVersionReaders() { return []; },
};

export function registerNoteAttachmentRoutes(app: FastifyInstance, context: ModuleContext): void {
  fileUseSites.register("knowledge", site);
  app.post("/api/v1" + route, { bodyLimit: maxBytes * 4 / 3 + 4096 }, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const identity = await resolveIdentity(context.config, request, reply);
    if (!identity) return reply;
    try {
      const noteId = params(request).noteId;
      const { id, name, data } = jsonBody(request);
      if (!uid.test(noteId ?? "") || typeof id !== "string" || !uuid.test(id) ||
          typeof name !== "string" || !name.trim() || name.length > 512 || /[\x00-\x1f\x7f/\\]/.test(name) ||
          typeof data !== "string" || data.length > maxBytes * 4 / 3 || !/^[a-z0-9+/]+={0,2}$/i.test(data)) {
        throw new HttpError(422, "Invalid Note attachment");
      }
      const bytes = Buffer.from(data, "base64");
      if (!bytes.length || bytes.length > maxBytes || bytes.toString("base64") !== data) throw new HttpError(422, "Invalid Note attachment");
      const db = dbPool(context.config);
      const requireWriter = async (tx: Queryable) => {
        const note = await new PgKnowledgeRepository(tx).getNote(identity, noteId!, { logRead: false, editor: "project", withoutBody: true });
        if (!note?.current_user_can_edit || note.status !== "active") throw new HttpError(404, "Note not found");
        return note;
      };
      const initial = await requireWriter(db);
      const prior = await attachment(db, identity.spaceId, id);
      const hash = createHash("sha256").update(bytes).digest("hex");
      const replay = (row: Use) => {
        if (row.note_id !== noteId || row.added_by_user_id !== identity.userId || row.name !== name || row.sha256 !== hash)
          throw new HttpError(409, "Attachment request already used");
        return wire(row);
      };
      if (prior) return reply.send(replay(prior));
      const original = await storeOriginal(context.config, db, {
        spaceId: identity.spaceId, chargedUserId: identity.userId, kind: "upload", fileName: name, byteSize: bytes.length, bytes: [bytes],
      });
      try {
        return reply.send(await withQueryableTransaction(db, async tx => {
          const owningProject = typeof initial.primary_project_id === "string" ? initial.primary_project_id : null;
          if (owningProject && !await canWriteProject(tx, identity.spaceId, owningProject, identity.userId, { lockAuthority: true }))
            throw new HttpError(404, "Note not found");
          await tx.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 FOR UPDATE", [identity.spaceId, noteId]);
          const current = await requireWriter(tx);
          if (current.primary_project_id !== initial.primary_project_id) throw new HttpError(409, "Note changed");
          const stored = await attachment(tx, identity.spaceId, id);
          if (stored) return replay(stored);
          const placed = await placeOriginal(tx, {
            spaceId: identity.spaceId, original, fileName: name, endpointId: id, file: null,
            holder: { userId: identity.userId }, chargedUserId: identity.userId, createdByUserId: identity.userId, originKind: "upload",
          });
          await addOriginalUse(tx, identity.spaceId, placed, { kind: "note_attachment", id, noteId }, identity.userId);
          return { id, name, size: bytes.length, image: raster.has(original.mediaType) };
        }));
      } catch (error) {
        if ((error as { code?: string; constraint?: string }).code !== "23505" ||
            (error as { constraint?: string }).constraint !== "file_uses_pkey") throw error;
        const raced = await attachment(db, identity.spaceId, id);
        if (raced) return reply.send(replay(raced));
        throw new HttpError(409, "Attachment request already used");
      } finally {
        await discardOriginal(db, original.ingestId).catch(() => undefined);
      }
    } catch (error) {
      return sendRouteError(reply, error);
    }
  });
  app.route({
    method: ["GET", "HEAD"], url: "/api/v1" + route + "/:attachmentId",
    async handler(request, reply) {
      reply.header("Cache-Control", "private, no-cache");
      const identity = await resolveIdentity(context.config, request, reply);
      if (!identity) return reply;
      try {
        const { noteId, attachmentId } = params(request);
        const db = dbPool(context.config);
        const unavailable = () => new HttpError(404, "Attachment unavailable");
        if (!attachmentId || !uuid.test(attachmentId)) throw unavailable();
        const { use, authorized } = await withQueryableTransaction(db, async tx => {
          await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
          const use = await attachment(tx, identity.spaceId, attachmentId);
          if (!use || use.note_id !== noteId) throw unavailable();
          const file = await authorizeFileUse(tx, { ...identity, includeOversight: true },
            { kind: "note_attachment", id: use.id }, use.version_id);
          if (!file) throw unavailable();
          return { use, authorized: file.authorized };
        });
        return await serveFile(reply, request, context.config, authorized, {
          conditional: true,
          ...(raster.has(use.media_type) ? {} : { download: { mediaType: use.media_type } }),
          beforeBytes: request.method === "HEAD" ? undefined : () => recordDetailRead(db, {
            spaceId: identity.spaceId, viewerUserId: identity.userId, resourceType: "space_object",
            resourceId: use.note_id, accessType: "note_attachment_read", unlessReadWithinMinutes: 10,
          }),
        });
      } catch (error) {
        return sendRouteError(reply, error);
      }
    },
  });
}
