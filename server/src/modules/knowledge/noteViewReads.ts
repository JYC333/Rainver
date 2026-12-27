import { NOTE_EXCERPT_SQL, PgKnowledgeRepository } from "./repository.js";
import { NoteDate, type MyNotesPlace, type NoteView, type StoredNoteProperty } from "@rainver/protocol";
import { contentFullReadSql } from "../access/contentAccessSql.js";
import { sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { taskReadableSql } from "../tasks/releaseGate.js";
import { HttpError, withReadSnapshot, type Queryable } from "../routeUtils/common.js";
import { spaceObjectWriteDecisions } from "./knowledgeWriteAccess.js";
import { normalizeNoteTag } from "./noteBodyIndex.js";
import { projectNotePropertyValues } from "./notePropertyReferences.js";

const BATCH = 40;
const base = `FROM notes n JOIN space_objects o ON o.id=n.object_id AND o.space_id=n.space_id
  JOIN spaces s ON s.id=n.space_id`;
const readable = `n.status='active' AND o.deleted_at IS NULL AND ($2::varchar IS NULL OR n.space_id=$2)
  AND ${contentFullReadSql("space_object", "o", "$1")}`;

type NoteKey = { id: string; space_id: string };
/** SQL ACL narrows the scan, then canonical lineage authorizes candidates
 * before a result can affect paging, grouping or Task deduplication. */
async function lineageExclusions(db: Queryable, userId: string, candidates: string, params: unknown[]) {
  const blocked: string[] = [];
  const { rows } = await db.query<NoteKey>(`SELECT DISTINCT c.id,c.space_id FROM (${candidates}) c
    WHERE EXISTS (SELECT 1 FROM provenance_links p
      WHERE p.space_id=c.space_id AND p.target_type='note' AND p.target_id=c.id)`, params);
  const spaces = new Map<string, string[]>();
  for (const row of rows) {
    const ids = spaces.get(row.space_id) ?? [];
    ids.push(row.id);
    spaces.set(row.space_id, ids);
  }
  for (const [space, ids] of spaces) {
    for (let start = 0; start < ids.length; start += 200) {
      const batch = ids.slice(start, start + 200);
      const allowed = await sourceLineageReadableTargets(db, space, "note", batch, { viewerUserId: userId });
      for (const id of batch) if (!allowed.has(id)) blocked.push(id);
    }
  }
  return blocked;
}

async function editDecisions<T extends NoteKey>(db: Queryable, userId: string, rows: T[]) {
  const result = new Map<string, boolean>();
  for (const spaceId of new Set(rows.map(row => row.space_id))) {
    const decisions = await spaceObjectWriteDecisions(db, { spaceId, userId }, rows.filter(row => row.space_id === spaceId).map(row => row.id));
    for (const [id, canEdit] of decisions) result.set(id, canEdit);
  }
  return result;
}

export async function readNoteView(db: Queryable, userId: string, spaceId: string | null, view: NoteView, offset: number, pageSize = BATCH) {
  return withReadSnapshot(db, async db => {
    const params: unknown[] = [userId, spaceId];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const filters = [readable];
    const { project, folder, personal_folder, subfolders } = view;
    if (project || folder || personal_folder || view.favorites) {
      const ids = await new PgKnowledgeRepository(db).myNoteIds(userId, {
        project, folder, personal_folder, subfolders, ...(view.favorites && { view: "favorites" as const }),
      }, Boolean(view.tag || view.q));
      filters.push(`n.object_id=ANY(${bind(ids)}::varchar[])`);
    }
    if (view.type_id) filters.push(`n.note_type_id=${bind(view.type_id)}`);
    if (view.q) filters.push(`position(lower(${bind(view.q)}::text) in lower(o.title))>0`);
    if (view.tag) filters.push(`EXISTS (SELECT 1 FROM note_tags x WHERE x.space_id=n.space_id AND x.note_id=n.object_id AND x.tag=${bind(normalizeNoteTag(view.tag))})`);
    if (view.group_by && view.date_from && view.date_before) {
      const key = bind(view.group_by);
      filters.push(`n.property_values->${key}::text->'definition'->>'kind'='date' AND n.property_values->${key}::text->>'value'>=${bind(view.date_from)}::text AND n.property_values->${key}::text->>'value'<${bind(view.date_before)}::text`);
    }
    if (view.property_id && view.property_value !== undefined) {
      const key = bind(view.property_id);
      const value = bind(view.property_value);
      filters.push(`(n.property_values->${key}::text->'definition'->>'kind')<>'note'
        AND (n.property_values->${key}::text->>'value'=${value}::text OR
          (jsonb_typeof(n.property_values->${key}::text->'value')='array' AND (n.property_values->${key}::text->'value') ? ${value}::text))`);
    }
    if (view.unscheduled && view.group_by) {
      const key = bind(view.group_by);
      filters.push(`NOT COALESCE(n.property_values->${key}::text->'definition'->>'kind'='date'
        AND n.property_values->${key}::text->>'value' IS NOT NULL,false)`);
    }
    const blocked = bind(await lineageExclusions(db, userId,
      `SELECT n.object_id AS id,n.space_id ${base} WHERE ${filters.join(" AND ")}`, params));
    filters.push(`NOT(n.object_id=ANY(${blocked}::varchar[]))`);
    let order = "o.updated_at DESC";
    if (view.sort === "title") order = "lower(o.title)";
    if (view.sort === "property" && view.property_id) {
      const key = bind(view.property_id);
      order = `CASE WHEN n.property_values->${key}::text->'definition'->>'kind'<>'note' THEN n.property_values->${key}::text->'value' END NULLS LAST`;
    }
    const limit = bind(pageSize + 1);
    const start = bind(offset);
    const { rows } = await db.query<NoteKey & {
      title: string; excerpt: string; space_name: string; type_id: string | null; type_name: string | null; type_name_zh: string | null;
      values: Record<string, StoredNoteProperty>; updated_at: Date; tags: string[];
    }>(`SELECT n.object_id AS id,n.space_id,s.name AS space_name,o.title,n.note_type_id AS type_id,
        ty.name AS type_name,ty.name_zh AS type_name_zh,n.property_values AS values,o.updated_at,${NOTE_EXCERPT_SQL("n", "o")} AS excerpt,
        ARRAY(SELECT x.tag FROM note_tags x WHERE x.space_id=n.space_id AND x.note_id=n.object_id ORDER BY x.tag LIMIT 100) AS tags
      ${base} LEFT JOIN note_types ty ON ty.id=n.note_type_id AND ty.space_id=n.space_id
      WHERE ${filters.join(" AND ")} ORDER BY ${order},n.object_id LIMIT ${limit} OFFSET ${start}`, params);
    const selected = rows.slice(0, pageSize);
    const decisions = await editDecisions(db, userId, selected);
    const targets = new Map(await Promise.all([...new Set(selected.map(row => row.space_id))].map(async space =>
      [space, await new PgKnowledgeRepository(db).readableNotePropertyTargets({ spaceId: space, userId }, selected.filter(row => row.space_id === space).map(row => row.values))] as const)));
    return { items: selected.map(row => ({ ...row, can_edit: decisions.get(row.id) === true,
      values: projectNotePropertyValues(row.values, targets.get(row.space_id)!) })),
      next_offset: rows.length > pageSize ? offset + pageSize : null };
  });
}

/** The Notes of the place the workbench is focused on, with all below it. Null: everywhere. */
async function notesWithin(db: Queryable, userId: string, within?: MyNotesPlace) {
  return within ? new PgKnowledgeRepository(db).myNoteIds(userId, { ...within, subfolders: "true" }, true) : null;
}

export async function readNoteTagPage(db: Queryable, userId: string, spaceId: string | null, q: string, after = "", within?: MyNotesPlace) {
  return withReadSnapshot(db, async db => {
    const params = [userId, spaceId, normalizeNoteTag(q), after, await notesWithin(db, userId, within)];
    const tagSource = `${base} JOIN note_tags x ON x.space_id=n.space_id AND x.note_id=n.object_id
      WHERE ${readable} AND position($3 in x.tag)=1 AND x.tag>$4 AND ($5::varchar[] IS NULL OR n.object_id=ANY($5))`;
    const blocked = await lineageExclusions(db, userId, `SELECT n.object_id AS id,n.space_id ${tagSource}`, params);
    const { rows } = await db.query<{ tag: string }>(`SELECT DISTINCT x.tag
      ${tagSource} AND NOT(n.object_id=ANY($6::varchar[]))
      ORDER BY x.tag LIMIT 31`, [...params, blocked]);
    const items = rows.slice(0, 30).map(row => row.tag);
    return { items, next_tag: rows.length > 30 ? items.at(-1)! : null };
  });
}

export async function readNoteTagNames(db: Queryable, userId: string, spaceId: string | null, q: string) {
  return (await readNoteTagPage(db, userId, spaceId, q)).items;
}

export async function readNoteTodos(db: Queryable, identity: { userId: string }, spaceId: string | null, input: {
  offset: number; pageSize?: number; today?: string; due?: string; status?: string; note_id?: string; within?: MyNotesPlace;
}) {
  return withReadSnapshot(db, async db => {
    const today = NoteDate.safeParse(input.today);
    if (!today.success) throw new HttpError(422, "Supply the current local date");
    const due = input.due ?? "all", state = input.status ?? "all";
    if (!["all", "today", "late", "future", "none"].includes(due) || !["all", "done", "open"].includes(state)) {
      throw new HttpError(422, "Invalid to-do filters");
    }
    const params = [identity.userId, spaceId, due, state, input.note_id ?? null, today.data, await notesWithin(db, identity.userId, input.within)];
    const pageSize = input.pageSize ?? BATCH;
    const matching = `SELECT * FROM (
        SELECT n.object_id AS id,n.space_id,s.name AS space_name,o.title,todo.block_id,todo.label,todo.due_on,
          CASE WHEN todo.task_id IS NULL THEN todo.checked
               WHEN t.id IS NOT NULL THEN t.status IN ('done','cancelled') END AS checked,
          t.id AS task_id,t.space_id AS task_space_id,t.status AS task_status,
          todo.task_id IS NOT NULL AS converted
        ${base}
        JOIN note_todos todo ON todo.space_id=n.space_id AND todo.note_id=n.object_id
        LEFT JOIN tasks t ON t.id=todo.task_id AND t.space_id=todo.task_space_id AND ${taskReadableSql("t", "$1")}
        WHERE ${readable} AND ($5::varchar IS NULL OR n.object_id=$5) AND ($7::varchar[] IS NULL OR n.object_id=ANY($7))
      ) candidates
      WHERE ($4='all' OR ($4='done' AND checked) OR ($4='open' AND checked IS NOT TRUE))
        AND ($3='all' OR ($3='none' AND due_on IS NULL) OR ($3='today' AND due_on=$6)
          OR ($3='late' AND due_on<$6) OR ($3='future' AND due_on>$6))`;
    const blocked = await lineageExclusions(db, identity.userId, matching, params);
    const { rows } = await db.query<NoteKey & {
      title: string; space_name: string; label: string; block_id: string; checked: boolean | null; due_on: string | null;
      task_id: string | null; task_space_id: string | null; task_status: string | null; converted: boolean;
    }>(`WITH ranked AS (
        SELECT *, row_number() OVER(PARTITION BY task_space_id,task_id,CASE WHEN task_id IS NULL THEN id END,
          CASE WHEN task_id IS NULL THEN block_id END ORDER BY id,block_id) AS copy
        FROM (${matching}) matches WHERE NOT(id=ANY($10::varchar[]))
      )
      SELECT * FROM ranked WHERE copy=1 ORDER BY due_on NULLS LAST,id,block_id LIMIT $8 OFFSET $9`,
      [...params, pageSize + 1, input.offset, blocked]);
    const selected = rows.slice(0, pageSize);
    const decisions = await editDecisions(db, identity.userId, selected);
    return { items: selected.map(row => ({ ...row, can_edit: !row.converted && decisions.get(row.id) === true })),
      next_offset: rows.length > pageSize ? input.offset + pageSize : null };
  });
}
