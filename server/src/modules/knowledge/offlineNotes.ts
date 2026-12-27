import { readNoteMetadataProjection } from "./noteMetadataProjection.js";
import { inventory, organization, stateHash } from "./offlineInventory.js";
import { randomUUID } from "node:crypto";
import { OFFLINE_SCOPE_CHANGED, type OfflineAccessRefusal, type OfflineNote, type OfflineNoteRequest, type OfflineResponse } from "@rainver/protocol";
import { lockPersonalReceiptSpace } from "../access/personalSpace.js";
import {
  HttpError,
  type Queryable,
  type SpaceUserIdentity,
  withQueryableTransaction,
} from "../routeUtils/common.js";
import { canonical } from "../systemActions/operations/requestIdentity.js";
import { admitNoteMutation } from "./noteObjectAdmission.js";
import { changeNoteOrganizer } from "./noteOrganizerOperation.js";
import { noteOrganizerState } from "./noteOrganizerState.js";
import { sha256 } from "./noteRevisionService.js";
import { withNoteWrites } from "./noteWriter.js";
import { advanceState, initialState, mergeBody, offlineDocument, stateMatchesDocument, validateBody } from "./offlineBody.js";
import { PgKnowledgeRepository } from "./repository.js";

type State = { generation: string; state: Buffer };
const unavailable = () => new HttpError(404, "Note unavailable");
const digest = (data: unknown) => sha256(canonical(data));

export async function storedOfflineBase(db: Queryable, id: string, version: number) {
  return (
    await db.query<State>("SELECT generation,state FROM note_offline_bases WHERE note_id=$1 AND version=$2", [
      id,
      version,
    ])
  ).rows[0];
}
async function persist(
  db: Queryable,
  id: string,
  version: number,
  state: Buffer,
  generation = String(randomUUID()),
) {
  await db.query(
    `INSERT INTO note_offline_bases(note_id,version,state,generation) VALUES($1,$2,$3,$4)
    ON CONFLICT DO NOTHING`,
    [id, version, state, generation],
  );
  await db.query("DELETE FROM note_offline_bases WHERE note_id=$1 AND version <= $2", [id, version - 32]);
}

async function continueEditorChain(db: Queryable, id: string, version: number, head: unknown) {
  const prior = (await db.query<State & { version: number }>(
    "SELECT version,generation,state FROM note_offline_bases WHERE note_id=$1 AND version BETWEEN $2-31 AND $2-1 ORDER BY version DESC LIMIT 1",
    [id, version],
  )).rows[0];
  if (!prior) return;
  const revisions = (await db.query<{ content_json: Record<string, unknown> }>(
    `SELECT content_json FROM note_revisions WHERE note_id=$1 AND version>$2 AND version<=$3
     AND source='user_edit' ORDER BY version`, [id, prior.version, version],
  )).rows;
  if (revisions.length !== version - prior.version || canonical(revisions.at(-1)?.content_json) !== canonical(head)) return;
  const state = advanceState(prior.state, revisions.map((r) => r.content_json));
  if (state) return { state, generation: prior.generation };
}

export async function offlineSnapshot(db: Queryable, person: SpaceUserIdentity, id: string): Promise<OfflineNote | null> {
  const { userId, spaceId } = person;
  const root = (
    await db.query<{ visibility: string }>(
      `SELECT visibility FROM space_objects
    WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND object_type='note' FOR SHARE`,
      [id, spaceId, userId],
    )
  ).rows[0];
  if (!root) return null;
  const detail = await new PgKnowledgeRepository(db).getNote(person, id, { editor: "personal" });
  if (!detail?.current_user_can_edit || !detail.can_read_content) return null;
  if (typeof detail.focus_area_id === "string") {
    const area = await db.query<{ name: string }>("SELECT name FROM focus_areas WHERE space_id=$1 AND id=$2", [spaceId, detail.focus_area_id]);
    detail.focus_area_name = area.rows[0]?.name ?? null;
  }
  const propertySnapshot = await readNoteMetadataProjection(db, person, id);
  if (propertySnapshot) {
    detail.note_metadata = propertySnapshot;
    detail.metadata_revision = propertySnapshot.revision;
    detail.type_revision = propertySnapshot.type_revision;
  }
  const body = offlineDocument(detail.content_json, detail.plain_text);
  if (!body) throw new HttpError(422, "Note body unavailable");
  const converted = body !== detail.content_json;
  detail.content_json = body;
  const version = Number(detail.version);
  let row = await storedOfflineBase(db, id, version);
  if (converted && row && !stateMatchesDocument(row.state, body)) {
    // Earlier readers could seed empty Yjs state for this head. Fence that
    // baseline without touching the Note or its historical revisions.
    await db.query(
      `UPDATE note_offline_bases SET state=$4,generation=$5
       WHERE note_id=$1 AND version=$2 AND generation=$3`,
      [id, version, row.generation, initialState(body), randomUUID()],
    );
    row = (await storedOfflineBase(db, id, version))!;
  }
  if (!row) {
    const continued = converted ? undefined : await continueEditorChain(db, id, version, body);
    await persist(db, id, version, continued?.state ?? initialState(body), continued?.generation);
    row = (await storedOfflineBase(db, id, version))!;
  }
  const state = row.state.toString("base64");
  const organizer = await noteOrganizerState(db, userId);
  const files = (
    await db.query<OfflineNote["files"][number]>(
      `SELECT operation AS id,filename,octet_length(attachment) AS size
    FROM note_offline_receipts WHERE note_id=$1 AND space_id=$2 AND user_id=$3 AND filename IS NOT NULL ORDER BY operation`,
      [id, spaceId, userId],
    )
  ).rows;
  const { favorite, folders, metadata, bodyScope } = organization(id, root.visibility, detail, organizer, files);
  return {
    id,
    detail,
    state,
    base: { version, generation: row.generation, metadata, bodyScope, stateHash: stateHash(row.state) },
    favorite,
    folders,
    files,
  };
}

export function syncNotes(
  pool: Queryable,
  person: SpaceUserIdentity,
  input: OfflineNoteRequest,
): Promise<OfflineResponse> {
  return withQueryableTransaction(pool, async (db): Promise<OfflineResponse> => {
    const { userId, spaceId } = person;
    const scopeChanged = new HttpError(404, "Scope unavailable", { code: OFFLINE_SCOPE_CHANGED } satisfies OfflineAccessRefusal);
    if (input.account !== userId || input.space !== spaceId) throw scopeChanged;
    if (input.action === "list") await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    try {
      if ((await lockPersonalReceiptSpace(db, userId)) !== spaceId) throw scopeChanged;
    } catch (error) {
      if (error instanceof HttpError && [403, 404, 409].includes(error.statusCode)) throw scopeChanged;
      throw error;
    }
    const repo = new PgKnowledgeRepository(db);
    if (input.action === "list") {
      const items = await inventory(db, person);
      return { result: "list", items, collections: await repo.listNoteCollections(person, true) };
    }
    const id = input.note;
    const read = async () => {
      const note = await offlineSnapshot(db, person, id);
      if (!note) throw unavailable();
      return note;
    };
    if (input.action === "read") return { result: "read", note: await read() };
    if (input.action === "download") {
      await read();
      const file = (
        await db.query<{ attachment: Buffer }>(
          `SELECT attachment FROM note_offline_receipts
        WHERE note_id=$1 AND space_id=$2 AND user_id=$3 AND operation=$4`,
          [id, spaceId, userId, input.file],
        )
      ).rows[0];
      if (!file?.attachment) throw unavailable();
      return { result: "download", data: file.attachment.toString("base64") };
    }
    const { change, operation } = input;
    const hash = digest(input);
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["offline:" + userId + operation]);
    const receipt = (
      await db.query<{ digest: string }>(
        `SELECT digest FROM note_offline_receipts
      WHERE user_id=$1 AND space_id=$2 AND operation=$3`,
        [userId, spaceId, operation],
      )
    ).rows[0];
    if (receipt && receipt.digest.split(":")[0] !== hash) throw new HttpError(409, "Operation already used");
    if (change.kind === "create" && !receipt) {
      if ((await db.query("SELECT 1 FROM space_objects WHERE id=$1", [id])).rows.length) throw unavailable();
      await admitNoteMutation(db, person, "knowledge.note.create", { primary_project_id: change.project });
      const reserved = await db.query(
        `INSERT INTO note_offline_identities(digest,space_id)
        VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING digest`,
        [sha256(id.toLowerCase()), spaceId],
      );
      if (!reserved.rows.length) throw unavailable();
      await withNoteWrites(db, (scope) =>
        scope.create({
          offlineId: id,
          spaceId,
          actor: { userId },
          title: change.title,
          visibility: "private",
          primaryProjectId: change.project,
          doc: validateBody(change.body),
          contentSchemaVersion: change.schemaVersion ?? 1,
        }),
      );
    } else {
      if (
        !(
          await db.query(
            "SELECT 1 FROM space_objects WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND object_type='note'",
            [id, spaceId, userId],
          )
        ).rows.length
      )
        throw unavailable();
      const folder = !receipt && change.kind === "status" ? change.folder : undefined;
      await admitNoteMutation(db, person, "knowledge.note.update", { note_id: id, collection_id: folder });
      await db.query("SELECT object_id FROM notes WHERE space_id=$1 AND object_id=$2 FOR UPDATE", [
        spaceId,
        id,
      ]);
      await noteOrganizerState(db, userId, true);
      const note = await read();
      if (receipt) return { result: "replay", note, replayAtHead: receipt.digest === hash + ":" + digest(note.base) };
      if (change.kind === "create") throw unavailable();
      const { base } = change;
      const conflict = { result: "conflict" as const, note };
      const stale = base.version !== note.base.version;
      const exact = change.resolve || change.kind === "status";
      const independentBody = change.kind === "edit" && !exact && base.bodyScope === note.base.bodyScope;
      if (
        (base.bodyScope !== undefined && base.bodyScope !== note.base.bodyScope) ||
        (!independentBody && base.metadata !== note.base.metadata) ||
        base.generation !== note.base.generation ||
        base.version > note.base.version || (exact && stale)
      ) return conflict;
      const ancestor = await storedOfflineBase(db, id, base.version);
      if (
        !ancestor ||
        ancestor.generation !== base.generation ||
        stateHash(ancestor.state) !== base.stateHash
      )
        return conflict;
      if (note.detail.status === "deleted" && change.kind !== "status") return conflict;
      switch (change.kind) {
        case "edit": {
          const merged = mergeBody(ancestor.state, Buffer.from(note.state, "base64"), change, stale);
          if (!merged) return conflict;
          const saved = await repo.updateNote(person, id, {
            expect_version: note.base.version,
            content_json: merged.body,
            content_schema_version: change.schemaVersion,
          });
          // The canonical writer may have assigned fresh block IDs.
          if (!merged.structural && canonical(saved.stored?.content_json) === canonical(merged.body)) {
            await persist(db, id, saved.version, merged.state, base.generation);
          }
          break;
        }
        // Bump the canonical revision as well. An older online editor submits
        // title with its body and must not undo an offline rename or trash.
        case "rename":
        case "status":
          if (folder && (change.kind !== "status" || change.status === "deleted" ||
              (note.detail.status !== "deleted" && !(note.detail.status === "archived" && change.status === "active"))))
            throw new HttpError(422, "Folder requires restore");
          await repo.updateNote(person, id, {
            ...(folder ? { collection_id: folder } : {}),
            ...(change.kind === "rename" ? { title: change.title } : { status: change.status }),
            expect_version: note.base.version,
            content_json: note.detail.content_json,
            content_schema_version: note.detail.content_schema_version,
            plain_text: note.detail.plain_text,
          });
          break;
        case "display":
          await repo.updateNote(person, id, { display_mode: change.mode });
          break;
        case "favorite":
        case "place":
        case "remove":
          await changeNoteOrganizer(db, userId, spaceId, { ...change, note: { id, space_id: spaceId } });
          break;
        case "upload":
          if (Buffer.from(change.data, "base64").toString("base64") !== change.data)
            throw new HttpError(422, "Invalid file");
      }
    }
    const file = change.kind === "upload" ? change : null;
    await db.query(
      `INSERT INTO note_offline_receipts(user_id,space_id,operation,note_id,digest,filename,attachment)
      VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [
        userId,
        spaceId,
        operation,
        id,
        hash,
        file?.filename ?? null,
        file ? Buffer.from(file.data, "base64") : null,
      ],
    );
    // Include the file just inserted in the post-write fingerprint. Old
    // digest-only receipts remain valid but cannot prove an unchanged head.
    const note = await read();
    await db.query(
      "UPDATE note_offline_receipts SET digest=$4 WHERE user_id=$1 AND space_id=$2 AND operation=$3",
      [userId, spaceId, operation, hash + ":" + digest(note.base)],
    );
    return { result: "applied", note };
  });
}
