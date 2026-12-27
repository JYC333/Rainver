import { projectNotePropertyValues } from "./notePropertyReferences.js";
import { removeAgentNoteDerivatives } from "./notePrivacyCleanup.js";
import { markdownToPm } from "./noteDocument.js";
import { NOTE_BODY_SCHEMA_VERSION, withLegacyNoteItemIds } from "@rainver/reader-document";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { type NoteMetadata, type NoteMetadataChange, type StoredNoteProperty } from "@rainver/protocol";
import { isDeepStrictEqual } from "node:util";
import { HttpError, type Queryable, type SpaceUserIdentity } from "../routeUtils/common.js";
import { spaceObjectWriteDecisions } from "./knowledgeWriteAccess.js";
import { isBodyNoteTag, normalizeNoteTag, setNoteTodo, visitNoteTags } from "./noteBodyIndex.js";
import { noteChildren } from "@rainver/reader-document";
import { withNoteWrites, type NoteWriteScope } from "./noteWriter.js";
import { PgKnowledgeRepository } from "./repository.js";
import { findNoteType, validNotePropertyValue } from "./noteTypes.js";

type Values = Record<string, StoredNoteProperty>;
type Snapshot = { edited_by_run?: string; type_id: string | null; values: Values; tags: string[] };
type MetadataRow = {
  note_type_id: string | null;
  property_values: Values;
  metadata_revision: number;
  owner_user_id: string | null;
};
const missing = () => new HttpError(404, "Note not found");
const conflict = () => new HttpError(409, "The value changed. Reload and try again.");

async function metadataRow(db: Queryable, identity: SpaceUserIdentity, id: string, locked = false) {
  const row = (await db.query<MetadataRow>(`SELECT n.note_type_id,n.property_values,n.metadata_revision,o.owner_user_id
    FROM notes n JOIN space_objects o ON o.id=n.object_id AND o.space_id=n.space_id
    WHERE n.space_id=$1 AND n.object_id=$2 AND o.deleted_at IS NULL AND n.status IN ('active','archived')
    ${locked ? "FOR UPDATE OF o,n" : ""}`, [identity.spaceId, id])).rows[0];
  if (!row) throw missing();
  return row;
}

async function readTags(db: Queryable, space: string, id: string) {
  return (await db.query<NoteMetadata["tags"][number]>(`SELECT tag,from_body,manual FROM note_tags
    WHERE space_id=$1 AND note_id=$2 ORDER BY tag`, [space, id])).rows;
}

export async function readNoteMetadata(db: Queryable, identity: SpaceUserIdentity, id: string, grants = true): Promise<NoteMetadata> {
  const repo = new PgKnowledgeRepository(db);
  const note = await repo.getNote(identity, id, { editor: "project", withoutBody: true, logRead: false });
  if (!note || note.can_read_content !== true) throw missing();
  const row = await metadataRow(db, identity, id);
  const type = await findNoteType(db, identity.spaceId, row.note_type_id);
  const canManage = Boolean(grants && type?.agent_private && row.owner_user_id === identity.userId);
  const agentGrants = canManage ? (await db.query<NoteMetadata["grants"][number]>(`SELECT a.id AS agent_id,a.name AS agent_name,
    CASE WHEN g.agent_id IS NULL THEN 'off' WHEN g.can_write THEN 'write' ELSE 'read' END AS mode
    FROM agents a LEFT JOIN private_note_agent_grants g
      ON g.agent_id=a.id AND g.note_id=$1 AND g.space_id=$2 AND g.owner_id=$3
    WHERE a.owner_user_id=$3 AND a.status='active' AND a.visibility='private' AND a.agent_kind='standard'
      AND a.access_project_id IS NULL AND a.project_id IS NULL
    ORDER BY a.name,a.id LIMIT 100`, [id, identity.spaceId, identity.userId])).rows : [];
  return {
    type_id: row.note_type_id, revision: row.metadata_revision,
    values: projectNotePropertyValues(row.property_values, await repo.readableNotePropertyTargets(identity, [row.property_values])),
    tags: await readTags(db, identity.spaceId, id),
    can_edit: note.current_user_can_edit === true,
    can_manage_grants: canManage, grants: agentGrants,
  };
}

export async function manualTags(db: Queryable, space: string, id: string, tags: string[]) {
  await db.query("DELETE FROM note_tags WHERE space_id=$1 AND note_id=$2 AND NOT from_body AND manual AND NOT(tag=ANY($3::varchar[]))", [space, id, tags]);
  await db.query("UPDATE note_tags SET manual=false WHERE space_id=$1 AND note_id=$2 AND from_body AND manual AND NOT(tag=ANY($3::varchar[]))", [space, id, tags]);
  if (tags.length) await db.query(`INSERT INTO note_tags(space_id,note_id,tag,manual)
    SELECT $1,$2,tag,true FROM unnest($3::varchar[]) tag
    ON CONFLICT (space_id,note_id,tag) DO UPDATE SET manual=true`, [space, id, tags]);
}

async function saveSnapshot(db: Queryable, identity: SpaceUserIdentity, id: string, row: MetadataRow, before: Snapshot, after: Snapshot, runId?: string) {
  if (isDeepStrictEqual(before, after)) return;
  if (Object.keys(after.values).length > 96 || Buffer.byteLength(JSON.stringify(after)) > 128_000 || after.tags.length > 100) {
    throw new HttpError(422, "Note metadata limit exceeded");
  }
  const next = row.metadata_revision + 1;
  await db.query(`INSERT INTO note_metadata_history(space_id,note_id,revision,snapshot,created_by)
    VALUES ($1,$2,$3,$4::jsonb,$6),($1,$2,$5,$7::jsonb,$6) ON CONFLICT DO NOTHING`,
  [identity.spaceId, id, row.metadata_revision, JSON.stringify(before), next, identity.userId, JSON.stringify({ ...after, ...(runId && { edited_by_run: runId }) })]);
  await db.query(`UPDATE notes SET note_type_id=$3,property_values=$4::jsonb,metadata_revision=$5
    WHERE space_id=$1 AND object_id=$2`, [identity.spaceId, id, after.type_id, JSON.stringify(after.values), next]);
  await db.query("UPDATE space_objects SET updated_at=now() WHERE space_id=$1 AND id=$2", [identity.spaceId, id]);
  if (!isDeepStrictEqual(before.tags, after.tags)) await manualTags(db, identity.spaceId, id, after.tags);
}

function hasBody(node: Record<string, unknown>): boolean {
  if (node.type === "text") return typeof node.text === "string" && Boolean(node.text.trim());
  if (node.type !== "doc" && node.type !== "paragraph") return true;
  return noteChildren(node).some(hasBody);
}

async function readBody(db: Queryable, space: string, id: string) {
  return (await db.query<{ version: number; content_json: Record<string, unknown> | null; plain_text: string | null }>(
    "SELECT version,content_json,plain_text FROM notes WHERE space_id=$1 AND object_id=$2", [space, id])).rows[0]!;
}

async function changeGrant(db: Queryable, identity: SpaceUserIdentity, id: string, input: Extract<NoteMetadataChange, { action: "grant" }>) {
  const { spaceId, userId } = identity;
  const params = [spaceId, id, input.agent_id, userId];
  if (input.mode === "off") {
    await db.query("DELETE FROM private_note_agent_grants WHERE space_id=$1 AND note_id=$2 AND agent_id=$3 AND owner_id=$4", params);
    return;
  }
  if (input.mode === "write") {
    const receipt = await db.query(`UPDATE private_note_agent_grants SET can_write=true
      WHERE space_id=$1 AND note_id=$2 AND agent_id=$3 AND owner_id=$4 RETURNING agent_id`, params);
    if (!receipt.rows.length) throw new HttpError(409, "Grant read access before enabling writes");
    return;
  }
  const result = await db.query(`INSERT INTO private_note_agent_grants(space_id,note_id,agent_id,owner_id,can_write)
    SELECT $1::varchar,$2::varchar,id,$4::varchar,$5::boolean FROM agents WHERE id=$3::varchar AND owner_user_id=$4::varchar AND status='active'
      AND visibility='private' AND agent_kind='standard' AND access_project_id IS NULL AND project_id IS NULL
    ON CONFLICT (space_id,note_id,agent_id) DO UPDATE SET owner_id=excluded.owner_id,can_write=excluded.can_write
    RETURNING agent_id`, [...params, false]);
  if (!result.rows.length) throw new HttpError(404, "Agent not found");
}

export async function lockedMetadataNote(scope: NoteWriteScope, identity: SpaceUserIdentity, id: string) {
  await scope.db.query(`SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE`, [identity.spaceId, id]);
  const row = await metadataRow(scope.db, identity, id, true);
  const repo = new PgKnowledgeRepository(scope.db);
  const head = await repo.getNote(identity, id, { logRead: false, editor: "project", withoutBody: true });
  if (!head || head.can_read_content !== true || !(await spaceObjectWriteDecisions(scope.db, identity, [id])).get(id)) throw missing();
  return { row, repo };
}

export async function changeNoteMetadata(db: Queryable, identity: SpaceUserIdentity, id: string, input: NoteMetadataChange, runId?: string) {
  const space = identity.spaceId;
  await withNoteWrites(db, async scope => {
    const tx = scope.db;
    const { row, repo } = await lockedMetadataNote(scope, identity, id);
    const type = await findNoteType(tx, space, row.note_type_id, "FOR SHARE");
    const before: Snapshot = { type_id: row.note_type_id, values: row.property_values,
      tags: (await readTags(tx, space, id)).filter(tag => tag.manual).map(tag => tag.tag) };
    const after: Snapshot = { ...before, values: { ...before.values } };
    switch (input.action) {
      case "type": {
        after.type_id = input.type_id;
        break;
      }
      case "remove_local": {
        const old = before.values[input.property_id];
        if (!old?.local) throw new HttpError(404, "Local property not found");
        if (old.revision !== input.expected) throw conflict();
        delete after.values[input.property_id];
        break;
      }
      case "property": {
        const old = before.values[input.property_id];
        if (input.expected !== (old?.revision ?? 0)) throw conflict();
        const shared = type?.properties.find(def => def.id === input.property_id);
        if (input.value === null && !input.definition && !old?.local) {
          delete after.values[input.property_id];
          break;
        }
        const def = shared ?? input.definition ?? old?.definition;
        if (!def || def.id !== input.property_id || (shared && input.definition) ||
            !validNotePropertyValue(def, input.value) || (input.definition && old && !old.local)) {
          throw new HttpError(422, "Invalid property definition or value");
        }
        if (def.kind === "note" && typeof input.value === "string") {
          const targets = await repo.readableNotePropertyTargets(identity, [{ [def.id]: {
            definition: def, value: input.value, local: !shared, revision: 0,
          } }], !!runId);
          if (!targets.has(input.value)) throw new HttpError(422, "Related Note is unavailable");
        }
        const local = !shared && (old?.local ?? true);
        after.values[input.property_id] = { definition: local ? { ...def, order: def.order ?? row.metadata_revision + 1 } : def,
          value: input.value, revision: row.metadata_revision + 1, local };
        break;
      }
      case "local_display": {
        const old = before.values[input.property_id];
        if (!old?.local) throw new HttpError(404, "Local property not found");
        if (old.revision !== input.expected) throw conflict();
        after.values[input.property_id] = {
          ...old,
          definition: { ...old.definition, show: input.show, order: input.order },
          revision: row.metadata_revision + 1,
        };
        break;
      }
      case "tag": {
        const tag = normalizeNoteTag(input.tag);
        after.tags = (input.present ? [...new Set([...before.tags, tag])] : before.tags.filter(value => value !== tag)).sort();
        break;
      }
      case "template": {
        const template = type?.templates.find(item => item.id === input.template_id);
        if (!template) throw new HttpError(404, "Template not found");
        const body = await readBody(tx, space, id);
        if (body.plain_text?.trim() || (body.content_json && Object.keys(body.content_json).length && hasBody(body.content_json))) {
          throw new HttpError(409, "A template can only fill an empty Note");
        }
        for (const [propertyId, value] of Object.entries(template.values)) {
          if (Object.hasOwn(after.values, propertyId)) continue;
          const definition = type?.properties.find(def => def.id === propertyId);
          if (definition && validNotePropertyValue(definition, value)) {
            after.values[propertyId] = { definition, value, revision: row.metadata_revision + 1, local: false };
          }
        }
        const result = await scope.write({ spaceId: space, noteId: id, userId: identity.userId, expectVersion: body.version,
          content: { kind: "doc", doc: template.body }, editorInput: true, schemaVersion: NOTE_BODY_SCHEMA_VERSION, source: "user_edit" });
        if (result.outcome !== "written") throw conflict();
        break;
      }
      case "todo": {
        const body = await readBody(tx, space, id);
        const doc = withLegacyNoteItemIds(body.content_json ?? {});
        if (!setNoteTodo(doc, input.block_id, input.checked, input.expected_checked)) throw new HttpError(409, "The to-do moved, was removed, or is now a Task");
        const result = await scope.write({ spaceId: space, noteId: id, userId: identity.userId, expectVersion: body.version,
          content: { kind: "doc", doc }, editorInput: true, schemaVersion: NOTE_BODY_SCHEMA_VERSION, source: runId ? "ai_adhoc" : "user_edit", runId });
        if (result.outcome !== "written") throw conflict();
        break;
      }
      case "grant":
        if (!type?.agent_private || row.owner_user_id !== identity.userId) throw missing();
        await changeGrant(tx, identity, id, input);
        break;
      case "restore": {
        if (input.expected !== row.metadata_revision) throw conflict();
        const { rows } = await tx.query<{ snapshot: Snapshot }>(`SELECT snapshot FROM note_metadata_history
          WHERE space_id=$1 AND note_id=$2 AND revision=$3`, [space, id, input.revision]);
        if (!rows[0]) throw new HttpError(404, "Metadata revision not found");
        after.type_id = rows[0].snapshot.type_id;
        after.tags = rows[0].snapshot.tags;
        const targets = await repo.readableNotePropertyTargets(identity, [rows[0].snapshot.values]);
        if (Object.values(rows[0].snapshot.values).some(value => value.definition.kind === "note" &&
            typeof value.value === "string" && !targets.has(value.value))) {
          throw new HttpError(422, "A related Note in this revision is unavailable");
        }
        after.values = Object.fromEntries(Object.entries(rows[0].snapshot.values).map(([key, value]) =>
          [key, { ...value, revision: row.metadata_revision + 1 }]));
        break;
      }
    }
    if (before.type_id !== after.type_id) {
      const next = await findNoteType(tx, space, after.type_id, "FOR SHARE");
      if (after.type_id && (!next || (!next.active && input.action !== "restore"))) throw new HttpError(404, "Note type not found");
      if (Boolean(type?.agent_private) !== Boolean(next?.agent_private)) {
        const confirmed = "confirm_private" in input && input.confirm_private;
        if (!confirmed || (type?.agent_private && row.owner_user_id !== identity.userId)) {
          throw new HttpError(409, next?.agent_private ? "Confirm making the Note private to Agents" :
            "The Note owner must confirm restoring ordinary Agent access");
        }
        await tx.query("DELETE FROM private_note_agent_grants WHERE space_id=$1 AND note_id=$2", [space, id]);
      }
      await saveSnapshot(tx, identity, id, row, before, after, runId);
      if (next?.agent_private) await removeAgentNoteDerivatives(tx, space, { noteId: id });
    } else {
      await saveSnapshot(tx, identity, id, row, before, after, runId);
    }
    if (before.type_id !== after.type_id) await scope.touch(space, id, identity.userId);
  });
  return readNoteMetadata(db, identity, id, !runId);
}

export async function renameNoteTags(db: Queryable, identity: SpaceUserIdentity, from: string, to: string, afterId: string) {
  const space = identity.spaceId;
  if (!isBodyNoteTag(to)) throw new HttpError(422, "Choose a tag that can also be recognized in the Note body");
  if (from === to) throw new HttpError(422, "Choose a different tag");
  const ids = (await db.query<{ note_id: string }>(`SELECT t.note_id FROM note_tags t
    JOIN space_objects o ON o.id=t.note_id AND o.space_id=t.space_id
    WHERE t.space_id=$1 AND t.tag=$2 AND t.note_id>$3 AND o.deleted_at IS NULL
      AND ${contentFullReadSql("space_object", "o", "$4")}
    ORDER BY t.note_id LIMIT 26`, [space, from, afterId, identity.userId])).rows.map(row => row.note_id);
  let changed = 0, skipped = 0;
  for (const id of ids.slice(0, 25)) {
    try {
      const didChange = await withNoteWrites(db, async scope => {
        const { row } = await lockedMetadataNote(scope, identity, id);
        const tags = await readTags(scope.db, space, id);
        const source = tags.find(tag => tag.tag === from);
        if (!source) return false;
        if (source.from_body) {
          const body = await readBody(scope.db, space, id);
          const doc = body.content_json?.type === "doc" ? body.content_json : markdownToPm(body.plain_text ?? "");
          const original = structuredClone(doc);
          visitNoteTags(doc, tag => tag === from ? to : tag);
          if (isDeepStrictEqual(doc, original)) {
            if (source.manual) await scope.db.query("UPDATE note_tags SET from_body=false WHERE space_id=$1 AND note_id=$2 AND tag=$3",
              [space, id, from]);
            else await scope.db.query("DELETE FROM note_tags WHERE space_id=$1 AND note_id=$2 AND tag=$3", [space, id, from]);
            if (!source.manual) return false;
          } else {
            const result = await scope.write({ spaceId: space, noteId: id, userId: identity.userId, expectVersion: body.version,
              content: { kind: "doc", doc }, editorInput: true, schemaVersion: NOTE_BODY_SCHEMA_VERSION, source: "user_edit" });
            if (result.outcome !== "written") throw conflict();
          }
        }
        const before = { type_id: row.note_type_id, values: row.property_values, tags: tags.filter(tag => tag.manual).map(tag => tag.tag) };
        const after = { ...before, tags: [...new Set(before.tags.map(tag => tag === from ? to : tag))].sort() };
        await saveSnapshot(scope.db, identity, id, row, before, after);
        return true;
      });
      if (didChange) changed += 1;
      else skipped += 1;
    } catch (error) {
      if (!(error instanceof HttpError && [403, 404, 409, 422].includes(error.statusCode))) throw error;
      if (error.statusCode === 404) {
        const visible = await new PgKnowledgeRepository(db).getNote(identity, id, { editor: "project", withoutBody: true, logRead: false });
        if (!visible || visible.can_read_content !== true) continue;
      }
      skipped += 1;
    }
  }
  return { changed, skipped, next_id: ids.length > 25 ? ids[24] : null };
}
