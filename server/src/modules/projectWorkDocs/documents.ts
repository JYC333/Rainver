import { configuredFrontendOrigin } from "../../config.js";
import { noteLinkTarget } from "../access/noteLinkTarget.js";
import { noteAgentReadableIds } from "../access/noteAgentPrivacy.js";
import { hasNoteTaskLink, noteAtomText, noteChildren } from "@rainver/reader-document";
import { createHash, randomUUID } from "node:crypto";
import { posix } from "node:path";
import { zipTextFiles } from "../archives/zip.js";
import type { Queryable } from "../routeUtils/common.js";
import { contentAccessLevelSql, contentAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { SOURCE_LINEAGE_PROVENANCE_TYPES, sourceLineageReadableTargets } from "../retrieval/sourcePolicy.js";
import { ensureProjectNotesFolder, projectOwningCollection } from "../knowledge/noteProjectFolders.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { restoreProjectNote } from "../knowledge/noteSystemRestore.js";
import { projectReaderIds } from "../projects/access.js";
import { heldBy, soleReader, unreleasedSources } from "./documentSources.js";
import { reinstate } from "./places.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import { BLOCK_ID_ATTR } from "../knowledge/noteBlockIds.js";
import {
  CONCLUSION_PLACEHOLDER, FRAME_SECTIONS, REQUIRED_DOCUMENTS, STRUCTURE_VERSION, WORK_DOCS_FOLDER_NAME, parseWorkDocTitle, pm, requiredTitle,
} from "./method/betterNotesMethod.js";
import { plainWords } from "./reword.js";
import type { WorkDocSet } from "./sets.js";
import { loadWorkDocSettings } from "./settings.js";
import { decodeAddressPart } from "./taskReferences.js";

type Block = Record<string, unknown>;

export interface WorkDocRow {
  note_id: string;
  title: string;
  slot_code: string;
  group_number: number | null;
  /** The directory of its own it belongs to (`sets.ts`); null for the main set. */
  collection_id: string | null;
  status: "active" | "deprecated";
  /** Another document has its place (`places.ts`): it is kept as it is, and is not the present `00`, required document or lead. */
  superseded: boolean;
  version: number;
  content_json: Record<string, unknown>;
  updated_at: string;
  system_blocks_json: SystemBlocks;
}

/**
 * The blocks the organiser wrote, by stable block id, with the hash of each as written. A key `nav:…` records a list the
 * system keeps (`navigation.ts`): its block, what it lists and what a person took out of it. `nav:gist`, `nav:summary`
 * and `nav:retired` are a group lead's (`leads.ts`).
 */
export type SystemBlocks = Record<string, {
  hash: string; entry_ids: string[]; block_id?: string; items?: string[]; dismissed?: string[]; signature?: string;
  /** A list's own lines, by what each is about, with the hash as written; `hash` is empty once a person's lines stand among them. */
  rows?: Record<string, string>;
  /** `nav:gist`: the document in one line. */
  text?: string;
  /** `nav:summary`: the blocks of the synthesis, each with its hash as written. */
  blocks?: Record<string, string>;
  /** Landed changes this paragraph was already checked against (`liveProgress.ts`). */
  reviewed?: string[];
  /** Of a passage a person had written (`agentEdits.ts`): the turn it came from and the documents it rests on. */
  run_id?: string; based_on?: string[];
}>;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** What the note editor fills in on every save, whatever was edited; the organiser writes none of it. */
const EDITOR_DEFAULTS: Record<string, Record<string, unknown>> = {
  link: { target: "_blank", rel: "noopener noreferrer nofollow" }, orderedList: { start: 1 }, tableCell: { colspan: 1, rowspan: 1 }, tableHeader: { colspan: 1, rowspan: 1 },
};

/** Nodes inside a block, whose own identity is not part of what the block says. */
const INNER_NODES: ReadonlySet<string> = new Set(["listItem", "taskItem", "tableRow", "tableCell", "tableHeader"]);

/** A node as it was written, without what only passing through the editor adds to it. */
function withoutEditorDefaults(node: Block): Block {
  const { attrs, content, marks, ...rest } = node;
  const defaults = EDITOR_DEFAULTS[String(node.type)] ?? {};
  const own = Object.entries((attrs as Record<string, unknown> | undefined) ?? {}).filter(([key, value]) => value !== null && value !== undefined && defaults[key] !== value &&
    !(key === BLOCK_ID_ATTR && INNER_NODES.has(String(node.type))));
  const inside = (list: unknown) => Array.isArray(list) ? list.map(item => withoutEditorDefaults(item as Block)) : list;
  return { ...rest, ...(own.length ? { attrs: Object.fromEntries(own) } : {}), ...(content === undefined ? {} : { content: inside(content) }), ...(marks === undefined ? {} : { marks: inside(marks) }) };
}

/** A top-level block's content, without its identity: equal hashes mean nobody changed the block, however often the document was saved. */
export const blockHash = (block: Block): string => hashAsIs(withoutEditorDefaults(block));

function hashAsIs(block: Block): string {
  const attrs = { ...(block.attrs as Record<string, unknown> | undefined ?? {}) };
  delete attrs[BLOCK_ID_ATTR];
  return createHash("sha256").update(canonical({ ...block, attrs })).digest("hex");
}

/** Whether a passage is still what a suggestion was made against. One made by an earlier release took the hash with the editor's defaults in it. */
export const isBlockAsHashed = (block: Block, expected: string | undefined): boolean => expected !== undefined && (blockHash(block) === expected || hashAsIs(block) === expected);

export const blockIdOf = (block: Block): string | null => {
  const value = (block.attrs as Record<string, unknown> | undefined)?.[BLOCK_ID_ATTR];
  return typeof value === "string" && value ? value : null;
};

/**
 * Records which blocks of a work document the organiser wrote from entries now (and forgets `dropped`), in the
 * caller's transaction. Only such blocks are ever updated in place; templates, headings, index lines and source
 * lines are never recorded, so they are never rewritten by the system.
 */
async function recordSystemBlocks(db: Queryable, spaceId: string, noteId: string, blocks: readonly Block[], entryIds: readonly string[], dropped: readonly string[] = []): Promise<void> {
  const added: SystemBlocks = {};
  if (entryIds.length) {
    for (const block of blocks) {
      const id = blockIdOf(block);
      if (id && headingLevel(block) === null) added[id] = { hash: blockHash(block), entry_ids: [...entryIds] };
    }
  }
  if (!Object.keys(added).length && !dropped.length) return;
  await db.query(
    `UPDATE project_work_doc_documents SET system_blocks_json = (system_blocks_json - $4::text[]) || $3::jsonb, updated_at=now()
      WHERE space_id=$1 AND note_id=$2`,
    [spaceId, noteId, JSON.stringify(added), [...dropped]],
  );
}

/** Whether a recorded block may be updated in place: the organiser wrote it from entries (a template block never is). */
export function updatableSystemBlock(record: SystemBlocks[string] | undefined): boolean {
  return Boolean(record && Array.isArray(record.entry_ids) && record.entry_ids.length > 0);
}

export function noteHref(spaceId: string, noteId: string): string {
  return `/spaces/${encodeURIComponent(spaceId)}/knowledge/notes/${encodeURIComponent(noteId)}`;
}

/**
 * The Project's work-document folder, a plain folder inside the Project's notes
 * folder. A person may rename or move it within the Project; when it is gone or
 * has left the Project, a new one is made.
 */
export async function ensureWorkDocsFolder(db: Queryable, spaceId: string, projectId: string): Promise<string> {
  const settings = await loadWorkDocSettings(db, spaceId, projectId, { lock: true });
  if (!settings) throw new Error("Project not found");
  if (settings.folder_id && await projectOwningCollection(db, spaceId, settings.folder_id) === projectId) return settings.folder_id;
  const parentId = await ensureProjectNotesFolder(db, spaceId, projectId);
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`note-collection-order:${spaceId}:${parentId}`]);
  // Start at the top without renumbering existing folders. Later moves are the user's.
  const id = randomUUID();
  const now = new Date().toISOString();
  await db.query(
    `INSERT INTO note_collections (id, space_id, parent_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at)
     VALUES ($1, $2, $3, $4, 'normal', $5, false, false, $6, $6)`,
    [id, spaceId, parentId, WORK_DOCS_FOLDER_NAME, 0, now],
  );
  await db.query(`UPDATE project_work_doc_settings SET folder_id=$3, updated_at=now() WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId, id]);
  return id;
}

async function projectOwner(db: Queryable, spaceId: string, projectId: string): Promise<string | null> {
  return (await db.query<{ owner_user_id: string | null }>(`SELECT owner_user_id FROM projects WHERE id=$1 AND space_id=$2`, [projectId, spaceId])).rows[0]?.owner_user_id ?? null;
}

/** The folder a set's documents lie in, flat: the main one, or for a directory of its own one inside it. */
export async function ensureSetFolder(db: Queryable, set: WorkDocSet): Promise<string> {
  const main = await ensureWorkDocsFolder(db, set.spaceId, set.projectId);
  if (set.id === null) return main;
  const row = (await db.query<{ folder_id: string | null }>(`SELECT folder_id FROM project_work_doc_collections WHERE space_id=$1 AND id=$2 FOR UPDATE`, [set.spaceId, set.id])).rows[0];
  if (!row) throw new Error("Work document directory not found");
  if (row.folder_id && await projectOwningCollection(db, set.spaceId, row.folder_id) === set.projectId) return row.folder_id;
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`note-collection-order:${set.spaceId}:${main}`]);
  const id = randomUUID();
  await db.query(
    `INSERT INTO note_collections (id, space_id, parent_id, name, system_role, sort_order, is_system, is_hidden, created_at, updated_at)
     SELECT $1::varchar, $2::varchar, $3::varchar, $4::varchar, 'normal', COALESCE(max(sort_order) + 1, 0), false, false, now(), now() FROM note_collections WHERE space_id=$2::varchar AND parent_id=$3::varchar`,
    // Under its own name once its `00` is everybody's (`nameSetFolder`).
    [id, set.spaceId, main, KEPT_FOLDER_NAME]);
  await db.query(`UPDATE project_work_doc_collections SET folder_id=$3, updated_at=now() WHERE space_id=$1 AND id=$2`, [set.spaceId, set.id, id]);
  return id;
}

/** What the folder of a directory is called while the directory is one person's: every reader of the Project sees its folders, by name. */
export const KEPT_FOLDER_NAME = "独立目录（内容未向项目开放）";

/** Gives a directory's folder its name, or takes it away while not every reader may know of the directory. One a person renamed stays as they named it. `was`: what the directory was called before. */
export async function nameSetFolder(db: Queryable, set: Pick<WorkDocSet, "spaceId" | "id" | "name">, open: boolean, was: string | null = null): Promise<void> {
  if (set.id === null) return;
  await db.query(
    `UPDATE note_collections f SET name=$3, updated_at=now() FROM project_work_doc_collections c
      WHERE c.space_id=$1 AND c.id=$2 AND f.space_id=c.space_id AND f.id=c.folder_id AND f.name=ANY($4::varchar[]) AND f.name<>$3`,
    [set.spaceId, set.id, open ? set.name : KEPT_FOLDER_NAME, [set.name, KEPT_FOLDER_NAME, ...(was === null ? [] : [was])]]);
}

/** Create one work document: a Project-visible Note in the folder, registered as a work document. */
export async function createWorkDocument(scope: NoteWriteScope, input: {
  spaceId: string; projectId: string; folderId: string; title: string; slotCode: string; groupNumber: number | null;
  blocks: Block[]; runId: string | null; collectionId?: string | null;
}): Promise<{ id: string; version: number }> {
  const owner = await projectOwner(scope.db, input.spaceId, input.projectId);
  const created = await scope.create({
    spaceId: input.spaceId,
    // Scaffolding and organisation are system writes into the Project's own folder; no person filed them.
    actor: { system: true },
    title: input.title,
    visibility: "space_shared",
    doc: { type: "doc", content: input.blocks },
    contentFormat: "prosemirror_json",
    ownerUserId: owner,
    createdByUserId: input.runId ? null : owner,
    createdByRunId: input.runId,
    primaryProjectId: input.projectId,
    collectionId: input.folderId,
    initialRevisionSource: "ai_work_docs",
  });
  const now = new Date().toISOString();
  await scope.db.query(
    `INSERT INTO project_work_doc_documents (space_id, note_id, project_id, slot_code, group_number, status, structure_version, created_at, updated_at, collection_id)
     VALUES ($1, $2, $3, $4, $5, 'active', $6, $7, $7, $8)`,
    [input.spaceId, created.id, input.projectId, input.slotCode, input.groupNumber, STRUCTURE_VERSION, now, input.collectionId ?? null],
  );
  // The template (reading protocol, positioning, headings) is not the organiser's to update: nothing is recorded here.
  await placeInReadingOrder(scope.db, input.spaceId, input.folderId, created.id);
  return { id: created.id, version: created.version };
}

/**
 * Where a work document stands in reading order: its number, and a dated
 * parallel piece (`P`) right after the numbered documents of its group (after
 * `X9`, before the next group's `X0`). Null for anything that is not a work
 * document of the structure.
 */
export function readingPosition(slotCode: string | null, groupNumber: number | null): number | null {
  if (slotCode === null) return null;
  const at = slotCode === "P" ? (groupNumber === null ? 93.5 : groupNumber * 10 + 9.5) : /^\d{2,3}$/.test(slotCode) ? Number(slotCode) : null;
  // Groups after the eighth (100 on) read between it and the retrospectives (90).
  return at !== null && at >= 100 ? 89.5 + at / 2500 : at;
}

/**
 * Files a work document in its folder in reading order — after the last work
 * document whose position is not greater than its own (so 00 comes first, a
 * `V2` or a reused number follows the documents already in its slot, and a
 * parallel piece follows its group and the group's earlier pieces) — without
 * moving anything else relative to each other: a person's own arrangement of
 * the folder (and of anything else in it) is kept. Only this folder is touched.
 */
export async function placeInReadingOrder(db: Queryable, spaceId: string, folderId: string, noteId: string): Promise<void> {
  const items = (await db.query<{ note_id: string; slot_code: string | null; group_number: number | null }>(
    `SELECT i.note_id, d.slot_code, d.group_number FROM note_collection_items i
       LEFT JOIN project_work_doc_documents d ON d.space_id=i.space_id AND d.note_id=i.note_id
      WHERE i.space_id=$1 AND i.collection_id=$2
      ORDER BY i.sort_order ASC, i.created_at ASC, i.id ASC FOR UPDATE OF i`,
    [spaceId, folderId],
  )).rows;
  const self = items.find(item => item.note_id === noteId);
  const own = self ? readingPosition(self.slot_code, self.group_number) : null;
  if (!self || own === null) return;
  const rest = items.filter(item => item.note_id !== noteId);
  const position = (item: { slot_code: string | null; group_number: number | null }) => readingPosition(item.slot_code, item.group_number);
  let at = -1;
  rest.forEach((item, index) => { const p = position(item); if (p !== null && p <= own) at = index; });
  // Nothing numbered lower: before the first work document (or where it was, when there is none).
  const insertAt = at >= 0 ? at + 1 : (() => { const first = rest.findIndex(item => position(item) !== null); return first >= 0 ? first : rest.length; })();
  const ordered = [...rest.slice(0, insertAt), self, ...rest.slice(insertAt)];
  if (ordered.every((item, index) => item.note_id === items[index]?.note_id)) return;
  await db.query(
    `UPDATE note_collection_items i SET sort_order=ordering.position - 1
       FROM unnest($3::varchar[]) WITH ORDINALITY AS ordering(note_id, position)
      WHERE i.space_id=$1 AND i.collection_id=$2 AND i.note_id=ordering.note_id`,
    [spaceId, folderId, ordered.map(item => item.note_id)],
  );
}

/** Brings back, as it was, the document of this number last put in the trash or the archive, unless it is kept to somebody other than `reader`. */
export async function restoreWorkDocument(scope: NoteWriteScope, input: { spaceId: string; projectId: string; folderId: string; slot: string; collectionId: string | null; reader: string | null }): Promise<boolean> {
  const row = (await scope.db.query<{ note_id: string }>(
    `SELECT d.note_id FROM project_work_doc_documents d
       JOIN notes n ON n.object_id=d.note_id AND n.space_id=d.space_id JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND d.slot_code=$3 AND d.collection_id IS NOT DISTINCT FROM $4 AND d.status='active' AND d.superseded_at IS NULL AND so.primary_project_id=$2 AND n.status IN ('deleted','archived')
        AND NOT EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.note_id=d.note_id AND s.released_at IS NULL AND s.owner_user_id IS DISTINCT FROM $5::varchar)
      ORDER BY COALESCE(so.deleted_at, so.archived_at) DESC NULLS LAST, d.created_at DESC LIMIT 1`, [input.spaceId, input.projectId, input.slot, input.collectionId, input.reader],
  )).rows[0];
  if (!row || !await restoreProjectNote(scope, { spaceId: input.spaceId, projectId: input.projectId, noteId: row.note_id, collectionId: input.folderId })) return false;
  await placeInReadingOrder(scope.db, input.spaceId, input.folderId, row.note_id);
  return true;
}

/**
 * Brings back required documents the structure lost. One in the trash or the
 * archive returns as it was, with every word and version a person left in it:
 * it is never replaced by an empty one. Only one that is really gone (deleted
 * for good, or moved out of the Project, where it stays) is made anew. One kept
 * to a person who does not read the Project alone any more is not there for the
 * others: they get one of their own, and nothing of it or its history opens. In
 * a directory that is one person's (`keptTo`) theirs are the ones there are. An
 * earlier one that gave its place away has it again before an empty one is made.
 */
async function recoverRequiredDocuments(scope: NoteWriteScope, set: WorkDocSet, input: { spaceId: string; projectId: string; folderId: string; runId: string | null }, keptTo: string | null): Promise<{ created: string[]; restored: number }> {
  const live = (await listWorkDocuments(scope.db, input.spaceId, input.projectId, set.id)).filter(doc => doc.status === "active" && !doc.superseded);
  const kept = await unreleasedSources(scope.db, input.spaceId, live.map(doc => doc.note_id)), reader = keptTo ?? soleReader(await projectReaderIds(scope.db, input.spaceId, input.projectId));
  const present = new Set(live.filter(doc => [null, reader].includes(heldBy(kept.get(doc.note_id)))).map(doc => doc.slot_code));
  const created: string[] = [];
  let restored = 0;
  for (const doc of REQUIRED_DOCUMENTS.filter(item => !present.has(item.slot))) {
    if (await restoreWorkDocument(scope, { ...input, slot: doc.slot, collectionId: set.id, reader }) || await reinstate(scope.db, { ...input, slot: doc.slot, collectionId: set.id, reader })) { restored++; continue; }
    created.push((await createWorkDocument(scope, { ...input, title: requiredTitle(doc.slot, set.name), slotCode: doc.slot, groupNumber: null, blocks: doc.blocks(), collectionId: set.id })).id);
  }
  return { created, restored };
}

/**
 * The required documents of a set (00, 01, 02, 90): created on first use, and brought
 * back before each later organisation when one is missing
 * (`recoverRequiredDocuments`); the caller then refreshes the navigation (`ensureStructure` in `navigation.ts`).
 */
export async function ensureWorkDocsStructure(scope: NoteWriteScope, set: WorkDocSet, runId: string | null, keptTo: string | null = null): Promise<{ created: string[]; restored: number; folderId: string; recovered: boolean }> {
  const input = { spaceId: set.spaceId, projectId: set.projectId, runId };
  const folderId = await ensureSetFolder(scope.db, set);
  // The documents of a directory of its own are made with it; its setting is the Project's.
  if (set.id !== null || (await loadWorkDocSettings(scope.db, input.spaceId, input.projectId, { lock: true }))!.initialized_at) {
    const { created, restored } = await recoverRequiredDocuments(scope, set, { ...input, folderId }, keptTo);
    return { created, restored, folderId, recovered: created.length + restored > 0 };
  }
  // `00` is the first document there is; the others are named in it by the navigation the caller refreshes.
  const created: string[] = [];
  for (const doc of REQUIRED_DOCUMENTS) created.push((await createWorkDocument(scope, { ...input, folderId, title: doc.title, slotCode: doc.slot, groupNumber: null, blocks: doc.blocks() })).id);
  await scope.db.query(`UPDATE project_work_doc_settings SET initialized_at=now(), updated_at=now() WHERE space_id=$1 AND project_id=$2`, [input.spaceId, input.projectId]);
  return { created, restored: 0, folderId, recovered: true };
}

/**
 * The live work documents of one set of the Project — the main one unless a
 * directory of its own is named — or of `all` of them, the main one first, as
 * the system sees them. Never reaches a person or a prompt unfiltered.
 */
export async function listWorkDocuments(db: Queryable, spaceId: string, projectId: string, set: string | null | "all" = null): Promise<WorkDocRow[]> {
  const result = await db.query<WorkDocRow>(
    `SELECT d.note_id, so.title, d.slot_code, d.group_number, d.collection_id, d.status, d.superseded_at IS NOT NULL AS superseded, n.version, n.content_json, d.system_blocks_json,
            to_char(so.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at
       FROM project_work_doc_documents d
       JOIN notes n ON n.object_id=d.note_id AND n.space_id=d.space_id
       JOIN space_objects so ON so.id=n.object_id AND so.space_id=n.space_id
      WHERE d.space_id=$1 AND d.project_id=$2 AND n.status='active' AND so.deleted_at IS NULL
        AND so.primary_project_id=$2 AND ($3::varchar = 'all' OR d.collection_id IS NOT DISTINCT FROM NULLIF($3::varchar, ''))
      ORDER BY d.collection_id ASC NULLS FIRST, d.slot_code ASC, so.created_at ASC`,
    [spaceId, projectId, set ?? ""],
  );
  return result.rows;
}

/** Work document index links contain the linked Note's title. Remove those
 * labels from Agent projections when the target has become private. */
export async function listAgentWorkDocuments(db: Queryable, spaceId: string, projectId: string, origin = configuredFrontendOrigin()): Promise<WorkDocRow[]> {
  const docs = await listWorkDocuments(db, spaceId, projectId, "all");
  type Target = { space: string; id: string };
  const referenced = new Map<string, Set<string>>([[spaceId, new Set(docs.map(doc => doc.note_id))]]);
  const idPattern = /^[a-zA-Z0-9_-]{1,36}$/;
  function targets(node: Block): Target[] {
    const refs: Target[] = [];
    const add = (space: unknown, id: unknown) => {
      if (typeof id === "string" && idPattern.test(id) && typeof space === "string" && idPattern.test(space)) {
        refs.push({ space, id });
      }
    };
    if (node.type === "noteBlockReference" || node.type === "notePointer") {
      const attrs = node.attrs as Block | undefined;
      add(attrs?.spaceId ?? spaceId, attrs?.noteId);
    }
    for (const mark of Array.isArray(node.marks) ? node.marks : []) {
      const href = mark.type === "link" ? mark.attrs?.href : undefined;
      if (typeof href !== "string") continue;
      const target = noteLinkTarget(href, { space_id: spaceId, id: "_" }, origin);
      if (target) add(target.space_id, target.id);
    }
    return refs;
  }
  function collect(node: Block) {
    for (const ref of targets(node)) {
      if (!referenced.has(ref.space)) referenced.set(ref.space, new Set());
      referenced.get(ref.space)!.add(ref.id);
    }
    noteChildren(node).forEach(collect);
  }
  for (const doc of docs) if (doc.content_json) collect(doc.content_json);
  const allowed = new Map(await Promise.all([...referenced].map(async ([space, ids]) =>
    [space, await noteAgentReadableIds(db, space, [...ids])] as const)));
  function project(node: Block): Block[] {
    if (targets(node).some(ref => !allowed.get(ref.space)?.has(ref.id))) return [];
    if (!Array.isArray(node.content)) return [node];
    // Drop the complete paragraph or heading when it labels a private target.
    if ((node.type === "paragraph" || node.type === "heading") &&
        noteChildren(node).some(child => targets(child).some(ref => !allowed.get(ref.space)?.has(ref.id)))) return [];
    const content = noteChildren(node).flatMap(project);
    if (!content.length && node.content.length && node.type !== "doc") return [];
    return [{ ...node, content }];
  }
  return docs.filter(doc => allowed.get(spaceId)?.has(doc.note_id))
    .map(doc => ({ ...doc, content_json: doc.content_json ? project(doc.content_json)[0] ?? { type: "doc", content: [] } : doc.content_json }));
}

/** Documents each listed person reads in full and that carry no Source lineage: safe for a shared reader set or a prompt.
 * The read predicate and the level are both required; the level alone answers a private row's own access level.
 * `trashed` also asks it of a document in the trash, for one that was already given to somebody. */
export async function documentsReadableByAll(db: Queryable, spaceId: string, noteIds: readonly string[], userIds: readonly string[], options: { trashed?: boolean; agent?: boolean } = {}): Promise<Set<string>> {
  if (!noteIds.length || !userIds.length) return new Set();
  const definition = contentResourceDefinition("space_object")!;
  let readable = options.agent ? await noteAgentReadableIds(db, spaceId, noteIds) : new Set(noteIds);
  const lineage = await db.query<{ target_id: string }>(
    `SELECT DISTINCT target_id FROM provenance_links WHERE space_id=$1 AND target_type='note' AND target_id=ANY($2::varchar[]) AND source_type=ANY($3::varchar[])`,
    [spaceId, [...readable], [...SOURCE_LINEAGE_PROVENANCE_TYPES]],
  );
  for (const row of lineage.rows) readable.delete(row.target_id);
  for (const userId of userIds) {
    if (!readable.size) break;
    const rows = await db.query<{ id: string }>(
      `SELECT so.id FROM space_objects so
        WHERE so.space_id=$1 AND so.id=ANY($2::varchar[])${options.trashed ? "" : " AND so.deleted_at IS NULL"}
          AND ${contentAccessSql({ definition, alias: "so", userExpr: "$3", includeOversight: false })}
          AND ${contentAccessLevelSql({ definition, alias: "so", userExpr: "$3", includeOversight: false })} = 'full'`,
      [spaceId, [...readable], userId],
    );
    readable = new Set(rows.rows.map(row => row.id));
  }
  return readable;
}

/** Documents this person reads in full, Source lineage included (the human surfaces). */
export async function documentsReadableBy(db: Queryable, spaceId: string, noteIds: readonly string[], userId: string): Promise<Set<string>> {
  if (!noteIds.length) return new Set();
  const definition = contentResourceDefinition("space_object")!;
  const rows = await db.query<{ id: string }>(
    `SELECT so.id FROM space_objects so
      WHERE so.space_id=$1 AND so.id=ANY($2::varchar[]) AND so.deleted_at IS NULL
        AND ${contentAccessSql({ definition, alias: "so", userExpr: "$3" })}
        AND ${contentAccessLevelSql({ definition, alias: "so", userExpr: "$3" })} = 'full'`,
    [spaceId, [...noteIds], userId],
  );
  return sourceLineageReadableTargets(db, spaceId, "note", rows.rows.map(row => row.id), { viewerUserId: userId });
}

export function headingLevel(block: Block): number | null {
  return block.type === "heading" ? Number((block.attrs as { level?: unknown } | undefined)?.level ?? 1) : null;
}

/** What a document says, as opposed to how it is framed or where that came from; null while it says nothing. */
export function documentBasis(doc: Pick<WorkDocRow, "content_json">): string | null {
  const said: string[] = [];
  let section = "";
  for (const block of (doc.content_json.content as Block[] | undefined) ?? []) {
    const level = headingLevel(block), text = pmBlockText(block).trim();
    if (level !== null) { if (level <= 2) section = text; continue; }
    if (text && !FRAME_SECTIONS.has(section) && !text.startsWith("来源：") && text !== CONCLUSION_PLACEHOLDER) said.push(blockHash(block));
  }
  return said.length ? createHash("sha256").update(JSON.stringify(said)).digest("hex") : null;
}

/** Gives a document another title; its number, id, links and history stay. A wrong number is the caller's to prevent. */
export async function renameWorkDocument(scope: NoteWriteScope, input: { spaceId: string; noteId: string; title: string; userId: string | null }): Promise<void> {
  await scope.db.query(`SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 FOR UPDATE`, [input.spaceId, input.noteId]);
  await scope.db.query(`UPDATE space_objects SET title=$3, updated_at=now() WHERE space_id=$1 AND id=$2`, [input.spaceId, input.noteId, input.title]);
  await scope.touch(input.spaceId, input.noteId, input.userId ?? undefined);
}

/** Where a section's blocks are: from after its heading up to the next one of its level. Null when there is none. */
export function sectionRange(content: readonly Block[], section: string): { start: number; end: number } | null {
  const at = content.findIndex(block => headingLevel(block) !== null && pmBlockText(block).trim() === section.trim());
  if (at < 0) return null;
  const level = headingLevel(content[at]!)!;
  const next = content.findIndex((block, index) => index > at && (headingLevel(block) ?? 99) <= level);
  return { start: at + 1, end: next < 0 ? content.length : next };
}

/** Adds to or replaces what a document's records say, in the caller's transaction. */
export async function mergeSystemBlocks(db: Queryable, spaceId: string, noteId: string, records: SystemBlocks): Promise<void> {
  await db.query(`UPDATE project_work_doc_documents SET system_blocks_json = system_blocks_json || $3::jsonb, updated_at=now() WHERE space_id=$1 AND note_id=$2`,
    [spaceId, noteId, JSON.stringify(records)]);
}

/**
 * Appends blocks at the end of a section, or as a new section at the end of
 * the document when no heading has that text. Existing blocks are kept as they
 * are, so a person's edits survive; the write is made at the version read under
 * the Note's lock.
 */
export async function appendToSection(scope: NoteWriteScope, input: {
  spaceId: string; noteId: string; section: string; blocks: Block[]; runId: string | null; userId?: string | null;
  /** The entries the first `entryBlocks` of `blocks` were written from: only those blocks may later be updated in place. */
  entryIds?: readonly string[]; entryBlocks?: number;
}): Promise<{ version: number; blockIds: string[] }> {
  await scope.db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE", [input.spaceId, input.noteId]);
  const locked = (await scope.db.query<{ version: number; content_json: Record<string, unknown> }>(
    `SELECT version, content_json FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE`, [input.noteId, input.spaceId],
  )).rows[0];
  if (!locked) throw new Error("Work document not found");
  const content = Array.isArray(locked.content_json?.content) ? [...locked.content_json.content as Block[]] : [];
  const range = sectionRange(content, input.section);
  const insertAt = range?.end ?? content.length;
  const blocks = range ? input.blocks : [pm.heading(2, input.section), ...input.blocks];
  const lead = blocks.length - input.blocks.length;
  // Drop a trailing empty paragraph the editor leaves in an empty document.
  const placeholder = content.length === 1 && content[0]?.type === "paragraph" && !pmBlockText(content[0]);
  const start = placeholder ? 0 : insertAt;
  const nextContent = placeholder ? blocks : [...content.slice(0, insertAt), ...blocks, ...content.slice(insertAt)];
  const result = await scope.write({
    spaceId: input.spaceId, noteId: input.noteId, expectVersion: locked.version,
    content: { kind: "doc", doc: { ...locked.content_json, type: "doc", content: nextContent } },
    source: input.userId ? "user_edit" : "ai_work_docs", runId: input.runId, userId: input.userId ?? null,
    diff: { work_docs: { section: input.section, inserted_at: insertAt, block_count: blocks.length } },
  });
  if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
  // What the organiser writes from entries is its own until someone changes it; a person's write is theirs from the start.
  if (!input.userId && input.entryBlocks) {
    const written = (result.note.content_json.content as Block[] | undefined) ?? [];
    await recordSystemBlocks(scope.db, input.spaceId, input.noteId, written.slice(start + lead, start + lead + input.entryBlocks), input.entryIds ?? []);
  }
  return { version: result.note.version, blockIds: result.addedBlockIds };
}

/**
 * Replaces blocks in place, only while each still has exactly the content its
 * caller based the change on (`expected`, block id → hash): the organiser's
 * own untouched block, or the text a suggestion was made against. Anything
 * else — a block a person edited, moved away or deleted — is a conflict and
 * nothing is written. History keeps the replaced text in the revision chain.
 */
export async function replaceBlocks(scope: NoteWriteScope, input: {
  spaceId: string; noteId: string; expected: Record<string, string>; blocks: Block[]; runId: string | null; userId?: string | null;
  /** As for `appendToSection`: the first `entryBlocks` of `blocks` were written from these entries. */
  entryIds?: readonly string[]; entryBlocks?: number;
}): Promise<{ outcome: "written"; version: number; blockIds: string[] } | { outcome: "conflict" }> {
  const targets = Object.keys(input.expected);
  if (!targets.length) return { outcome: "conflict" };
  await scope.db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE", [input.spaceId, input.noteId]);
  const locked = (await scope.db.query<{ version: number; content_json: Record<string, unknown> }>(
    `SELECT version, content_json FROM notes WHERE object_id=$1 AND space_id=$2 FOR UPDATE`, [input.noteId, input.spaceId],
  )).rows[0];
  if (!locked) return { outcome: "conflict" };
  const content = Array.isArray(locked.content_json?.content) ? [...locked.content_json.content as Block[]] : [];
  const positions = targets.map(id => content.findIndex(block => blockIdOf(block) === id));
  if (positions.some((at, i) => at < 0 || !isBlockAsHashed(content[at]!, input.expected[targets[i]!]))) return { outcome: "conflict" };
  const first = Math.min(...positions);
  const drop = new Set(targets);
  const kept = content.filter(block => !drop.has(blockIdOf(block) ?? ""));
  // No target lies before the first one, so it keeps its index once the targets are removed.
  const nextContent = [...kept.slice(0, first), ...input.blocks, ...kept.slice(first)];
  const result = await scope.write({
    spaceId: input.spaceId, noteId: input.noteId, expectVersion: locked.version,
    content: { kind: "doc", doc: { ...locked.content_json, type: "doc", content: nextContent } },
    source: input.userId ? "user_edit" : "ai_work_docs", runId: input.runId, userId: input.userId ?? null,
    diff: { work_docs: { replaced_block_ids: targets, block_count: input.blocks.length } },
  });
  if (result.outcome !== "written") return { outcome: "conflict" };
  const written = (result.note.content_json.content as Block[] | undefined) ?? [];
  await recordSystemBlocks(scope.db, input.spaceId, input.noteId, input.userId ? [] : written.slice(first, first + (input.entryBlocks ?? 0)), input.entryIds ?? [], targets);
  return { outcome: "written", version: result.note.version, blockIds: result.addedBlockIds };
}

/** What every top-level block of a document says, by its id. */
export function blockHashes(doc: { content?: unknown }): Record<string, string> {
  return Object.fromEntries((Array.isArray(doc?.content) ? doc.content as Block[] : []).flatMap(block => { const id = blockIdOf(block); return id ? [[id, blockHash(block)]] : []; }));
}

/** The current hash of each named top-level block, or null where it is gone. */
export function currentBlockHashes(doc: Record<string, unknown>, ids: readonly string[]): Record<string, string | null> {
  const content = Array.isArray(doc?.content) ? doc.content as Block[] : [];
  return Object.fromEntries(ids.map(id => {
    const block = content.find(candidate => blockIdOf(candidate) === id);
    return [id, block ? blockHash(block) : null];
  }));
}

export interface OutlineSection { section: string; blocks: Array<{ block_id: string | null; text: string; updatable: boolean; by_person?: true; as_of?: string }> }

/** Text shown cut short never ends inside a link. */
const PARTIAL_LINK = /\[[^\]\n]*(?:\](?:\([^)\n]*)?)?$/u;

/**
 * A document's outline for a prompt: each section with its blocks (bounded),
 * every block by its stable id, and whether it may be rewritten in place
 * (`updatable`): the organiser's own while nobody changed it since, and a
 * person's (`by_person`) when it is words alone and shown whole, so nothing it
 * says can be lost unseen. `kept` names the sections never rewritten from here.
 * `render` states what a block reads as (its Task links, `taskLinkRenderer`);
 * the bound counts the words a reader sees, not the link addresses. `asOf`
 * dates an updatable block by the entries it was written from.
 */
export function documentOutline(doc: Record<string, unknown>, systemBlocks: SystemBlocks = {}, render: (block: Block) => Block = block => block, maxChars = 900, asOf: (entryIds: readonly string[]) => string | null = () => null, kept: (section: string) => boolean = section => FRAME_SECTIONS.has(section)): OutlineSection[] {
  const content = Array.isArray(doc?.content) ? doc.content as Block[] : [];
  const sections: Array<OutlineSection & { used: number }> = [];
  let current: OutlineSection & { used: number } = { section: "", blocks: [], used: 0 };
  for (const block of content) {
    if (headingLevel(block) !== null && headingLevel(block)! <= 2) {
      if (current.section || current.blocks.length) sections.push(current);
      current = { section: pmBlockText(block), blocks: [], used: 0 };
      continue;
    }
    const text = pmBlockText(block);
    if (!text || current.used >= maxChars) continue;
    const id = blockIdOf(block);
    const room = maxChars - current.used;
    const full = pmBlockText(render(block));
    const excerpt = text.length <= room ? full : full.slice(0, room).replace(PARTIAL_LINK, "");
    current.used += Math.min(text.length, room);
    const own = Boolean(id && updatableSystemBlock(systemBlocks[id]) && systemBlocks[id]!.hash === blockHash(block));
    const theirs = !own && Boolean(id) && text.length <= room && !kept(current.section) && !text.startsWith("来源：") && text !== CONCLUSION_PLACEHOLDER && plainWords(block);
    const at = id && systemBlocks[id]?.entry_ids.length ? asOf(systemBlocks[id]!.entry_ids) : null;
    current.blocks.push({ block_id: id, text: excerpt, updatable: own || theirs, ...(theirs ? { by_person: true as const } : {}), ...(at ? { as_of: at } : {}) });
  }
  if (current.section || current.blocks.length) sections.push(current);
  return sections.map(({ section, blocks }) => ({ section, blocks }));
}

/** Plain text of a whole document, for read-back. */
export function documentText(doc: Record<string, unknown>): string {
  return pmToMarkdown(doc, () => null);
}

function markdownLink(label: string, target: unknown): string {
  return `[${label.replace(/[\[\]\\]/g, "\\$&")}](${String(target ?? "").replace(/[()\s]/g, char => encodeURIComponent(char).replace("(", "%28").replace(")", "%29"))})`;
}

function noteFileHref(attrs: Block, inline = false): string | null {
  const { noteId, fileId, spaceId } = attrs;
  if (![noteId, fileId, spaceId].every(id => typeof id === "string" && /^[a-z0-9_-]{1,36}$/i.test(id))) return null;
  return `/api/v1/knowledge/notes/${noteId}/attachments/${fileId}?space_id=${spaceId}${inline ? "&disposition=inline" : ""}`;
}

const escapeHtml = (value: string) => value.replace(/[<&>"]/g, char =>
  ({ "<": "&lt;", "&": "&amp;", ">": "&gt;", '"': "&quot;" })[char]!);
const prefixLines = (value: string, prefix: string) => value.split("\n").map(line => prefix + line).join("\n");

function inlineMarkdown(nodes: unknown, rewrite: (href: string) => string | null, html = false): string {
  if (!Array.isArray(nodes)) return "";
  return nodes.map(raw => {
    const node = raw as Block;
    const attrs = (node.attrs ?? {}) as Block;
    if (node.type === "noteDate") return html ? escapeHtml(String(attrs.date ?? "")) : String(attrs.date ?? "");
    if (node.type === "inlineMath") return html ? `<code>${escapeHtml(String(attrs.latex ?? ""))}</code>` : `$${attrs.latex ?? ""}$`;
    if (node.type === "noteTaskLink") {
      const target = `/spaces/${encodeURIComponent(String(attrs.spaceId ?? ""))}/tasks/${encodeURIComponent(String(attrs.taskId ?? ""))}`;
      return html ? `<a href="${target}">Rainver Task</a>` : markdownLink("Rainver Task", target);
    }
    if (node.type === "hardBreak") return html ? "<br>" : "  \n";
    if (node.type !== "text") return inlineMarkdown(node.content, rewrite, html);
    let value = String(node.text ?? "");
    if (html) value = escapeHtml(value);
    const marks = Array.isArray(node.marks) ? node.marks as Block[] : [];
    for (const mark of marks) {
      if (html) {
        const tag = ({ code: "code", bold: "strong", italic: "em", strike: "s", underline: "u" } as Record<string, string>)[String(mark.type)];
        if (tag) value = `<${tag}>${value}</${tag}>`;
      } else if (mark.type === "code") value = `\`${value}\``;
      else if (mark.type === "bold") value = `**${value}**`;
      else if (mark.type === "italic") value = `*${value}*`;
    }
    const link = marks.find(mark => mark.type === "link");
    if (link) {
      const href = String((link.attrs as { href?: unknown } | undefined)?.href ?? "");
      const target = rewrite(href) ?? href;
      if (!html) return `[${value}](${target})`;
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(target.replace(/[\s\u0000-\u001f\u007f]+/g, ""))?.[1];
      if (!scheme || /^(https?|ftps?|mailto|tel|callto|sms|cid|xmpp)$/i.test(scheme)) {
        value = `<a href="${escapeHtml(target)}">${value}</a>`;
      }
    }
    return value;
  }).join("");
}

/** The number an ordered list begins with. */
export function listStart(list: Block): number {
  const start = Number((list.attrs as { start?: unknown } | undefined)?.start ?? 1);
  return Number.isInteger(start) && start >= 0 ? start : 1;
}

function blockMarkdown(block: Block, rewrite: (href: string) => string | null): string {
  const children = Array.isArray(block.content) ? block.content as Block[] : [];
  const attrs = (block.attrs ?? {}) as Block;
  switch (block.type) {
    case "heading": return `${"#".repeat(Math.min(6, headingLevel(block) ?? 1))} ${inlineMarkdown(children, rewrite)}`;
    case "paragraph": return inlineMarkdown(children, rewrite);
    case "bulletList":
    case "orderedList":
    case "taskList":
      return children.map((item, index) => {
        const attrs = (item.attrs ?? {}) as Block;
        const linked = hasNoteTaskLink(item);
        const marker = block.type === "orderedList" ? `${listStart(block) + index}.` : block.type === "taskList" && !linked ? `- [${attrs.checked ? "x" : " "}]` : "-";
        const indent = " ".repeat(block.type === "orderedList" ? marker.length + 1 : 2);
        const parts = noteChildren(item).map((child, i) => {
          const rendered = blockMarkdown(child, rewrite);
          if (i !== 0 || child.type !== "paragraph") {
            const list = ["bulletList", "orderedList", "taskList"].includes(String(child.type));
            return (list ? "" : "\n") + prefixLines(rendered, indent);
          }
          return marker + " " + prefixLines(rendered, indent).slice(indent.length) + (attrs.dueOn ? ` (${attrs.dueOn})` : "");
        });
        return parts.join("\n");
      }).join("\n");
    case "blockquote": return prefixLines(children.map(child => blockMarkdown(child, rewrite)).join("\n\n"), "> ");
    case "codeBlock": return `\`\`\`\n${pmBlockText(block)}\n\`\`\``;
    case "blockMath": return `$$\n${attrs.latex ?? ""}\n$$`;
    case "noteCallout": return [`> [!${String(attrs.tone ?? "info").toUpperCase()}]`, ...children.flatMap(child =>
      blockMarkdown(child, rewrite).split("\n").map(line => `> ${line}`))].join("\n");
    case "details": {
      const [summary, body] = children;
      const title = inlineMarkdown(summary?.content, rewrite).replace(/[<&>]/g, char => ({ "<": "&lt;", "&": "&amp;", ">": "&gt;" })[char]!);
      const content = noteChildren(body ?? {}).map(child => blockMarkdown(child, rewrite)).join("\n\n");
      return `<details${attrs.open ? " open" : ""}><summary>${title}</summary>\n\n${content}\n\n</details>`;
    }
    case "table": {
      const rows = children.map(row => `<tr>${noteChildren(row).map(cell => {
        const tag = cell.type === "tableHeader" ? "th" : "td";
        const cellAttrs = (cell.attrs ?? {}) as Block;
        const spans = ["colspan", "rowspan"].map(name => Number(cellAttrs[name]) > 1 ? ` ${name}="${Math.floor(Number(cellAttrs[name]))}"` : "").join("");
        const text = noteChildren(cell).map(child => child.type === "paragraph" ? inlineMarkdown(child.content, rewrite, true) : escapeHtml(blockMarkdown(child, rewrite))).join("<br>");
        return `<${tag}${spans}>${text}</${tag}>`;
      }).join("")}</tr>`);
      return `<table>\n${rows.join("\n")}\n</table>`;
    }
    case "noteBookmark": return [markdownLink(String(attrs.title || attrs.href || ""), attrs.href), attrs.description].filter(Boolean).join("\n\n");
    case "noteAttachment":
    case "image": {
      const label = noteAtomText(block) ?? "";
      const target = noteFileHref(attrs, block.type === "image");
      return target ? (block.type === "image" ? "!" : "") + markdownLink(label, target) : label;
    }
    case "horizontalRule": return "---";
    default: return pmBlockText(block);
  }
}

export function pmToMarkdown(doc: Record<string, unknown>, rewrite: (href: string) => string | null): string {
  const content = Array.isArray(doc?.content) ? doc.content as Block[] : [];
  return content.map(block => blockMarkdown(block, rewrite)).filter(text => text.trim()).join("\n\n");
}

export function exportFileName(title: string, used: Set<string>): string {
  const parsed = parseWorkDocTitle(title);
  const base = (parsed.ok ? (parsed.form === "numbered" ? `${parsed.slot}-${parsed.shortWord}${parsed.version ? `-V${parsed.version}` : ""}-${parsed.description}` : `${parsed.date}-${parsed.shortWord}-${parsed.description}`) : title)
    .replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, "-").replace(/\s+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "document";
  let name = `${base}.md`;
  for (let n = 2; used.has(name); n++) name = `${base}-${n}.md`;
  used.add(name);
  return name;
}

async function listDirectoryNames(db: Queryable, spaceId: string, projectId: string): Promise<Array<{ id: string; name: string }>> {
  return (await db.query<{ id: string; name: string }>(`SELECT id, name FROM project_work_doc_collections WHERE space_id=$1 AND project_id=$2`, [spaceId, projectId])).rows;
}

const NOTE_LINK = /^\/spaces\/([^/]+)\/(?:knowledge\/notes|projects\/[^/]+\/notes)\/([^/?#]+)(#.*)?$|^\/(?:knowledge\/notes|projects\/[^/]+\/notes)\/([^/?#]+)(#.*)?$/;

/**
 * The Project's work documents as Markdown files, links between them made
 * relative. Only documents the requester reads in full are included; a link
 * to anything else keeps its original address.
 */
export async function exportWorkDocsZip(db: Queryable, spaceId: string, projectId: string, viewerUserId: string): Promise<{ zip: Uint8Array; files: string[]; noteIds: string[] }> {
  const docs = await listWorkDocuments(db, spaceId, projectId, "all");
  const readable = await documentsReadableBy(db, spaceId, docs.map(doc => doc.note_id), viewerUserId);
  const included = docs.filter(doc => readable.has(doc.note_id));
  // Each directory of its own is one in the archive too, with its own numbers.
  // One whose own `00` they do not read is not named to them, also where they read a document in it.
  const named = (id: string) => included.some(doc => doc.collection_id === id && doc.slot_code === "00"), taken = new Set<string>();
  const places = new Map((await listDirectoryNames(db, spaceId, projectId)).filter(({ id }) => included.some(doc => doc.collection_id === id)).map(({ id, name }) => [id, `${exportFileName(named(id) ? name : KEPT_FOLDER_NAME, taken).slice(0, -3)}/`]));
  const used = new Map<string, Set<string>>();
  const folderOf = (doc: WorkDocRow) => (doc.collection_id ? places.get(doc.collection_id) ?? "" : "") + (doc.status === "deprecated" ? "deprecated/" : doc.superseded ? "earlier/" : "");
  const names = new Map(included.map(doc => { const folder = folderOf(doc); if (!used.has(folder)) used.set(folder, new Set()); return [doc.note_id, folder + exportFileName(doc.title, used.get(folder)!)]; }));
  const files: Record<string, string> = {};
  for (const doc of included) {
    const own = names.get(doc.note_id)!;
    const rewrite = (href: string): string | null => {
      const match = NOTE_LINK.exec(href);
      if (!match) return null;
      const space = match[1] ? decodeAddressPart(match[1]) : spaceId;
      const target = decodeAddressPart(match[2] ?? match[4] ?? "");
      const name = space === spaceId && target ? names.get(target) : undefined;
      if (!name) return null;
      const relative = posix.relative(posix.dirname(own), name);
      return relative.startsWith(".") ? relative : `./${relative}`;
    };
    files[own] = `# ${doc.title}\n\n${pmToMarkdown(doc.content_json, rewrite)}\n`;
  }
  return { zip: zipTextFiles(files), files: Object.keys(files), noteIds: included.map(doc => doc.note_id) };
}
