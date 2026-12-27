import { createHash, randomUUID } from "node:crypto";
import type { WorkDocGroup } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import type { NoteRevisionSource } from "../knowledge/noteRevisionService.js";
import {
  CONCLUSION_PLACEHOLDER, FRAME_SECTIONS, MAX_GROUP, POSITIONING, REQUIRED_SLOTS, USAGE, WORK_DOCS_FOLDER_NAME, composeTitle, deprecatedTitle, directoryName, nextDeprecatedSlot, parseWorkDocTitle, pm, readRequestedTitle, sameWords, slotKind,
} from "./method/betterNotesMethod.js";
import {
  blockHash, blockIdOf, documentBasis, ensureWorkDocsStructure, headingLevel, listWorkDocuments, mergeSystemBlocks, noteHref, placeInReadingOrder, renameWorkDocument, sectionRange, type SystemBlocks, type WorkDocRow,
} from "./documents.js";
import { WorkDocsPlacer } from "./placement.js";
import { specifics } from "./saidFrom.js";
import { listDirectories, saveGroups, type WorkDocSet } from "./sets.js";

/**
 * Changes to documents as a whole: rename, merge, split, deprecate, and a
 * directory of its own. The server moves the blocks themselves, so no word
 * passes through a model and none is lost. A document keeps its id, so every
 * link to it and its history hold; one that is left behind says where its
 * content went and stays as a trace. Every change is on record
 * (`project_work_doc_changes`) and is undone, per document, from its Note's
 * own history. The caller holds the Project's setting row and commits it with
 * whatever else the same request does.
 */

type Block = Record<string, unknown>;

export interface ChangeContext {
  spaceId: string; projectId: string; runId: string | null; userId: string | null;
  source: NoteRevisionSource;
  reason?: string | null;
  /** Names one request, so asking it twice changes nothing twice. */
  requestKey?: string | null;
}

export type ChangeAction = "write" | "rename" | "merge" | "split" | "deprecate" | "open_directory" | "move" | "withdraw";
export type Restructured<T = object> = ({ ok: true } & T) | { ok: false; reason: string };
const refuse = (reason: string) => ({ ok: false, reason }) as const;

export async function recordChange(db: Queryable, ctx: ChangeContext, action: ChangeAction, noteId: string | null, detail: Record<string, unknown>): Promise<void> {
  await db.query(
    `INSERT INTO project_work_doc_changes (id, space_id, project_id, note_id, action, detail_json, reason, actor_user_id, run_id, request_key, created_at)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,clock_timestamp())`,
    [randomUUID(), ctx.spaceId, ctx.projectId, noteId, action, JSON.stringify(detail), ctx.reason?.slice(0, 400) ?? null, ctx.userId, ctx.runId, ctx.requestKey ?? null],
  );
}

export interface LockedDocument { version: number; content: Block[]; doc: Record<string, unknown>; records: SystemBlocks }

export async function lockDocument(db: Queryable, spaceId: string, noteId: string): Promise<LockedDocument> {
  await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 AND object_type='note' FOR UPDATE", [spaceId, noteId]);
  const row = (await db.query<{ version: number; content_json: Block; system_blocks_json: SystemBlocks }>(
    `SELECT n.version, n.content_json, d.system_blocks_json FROM notes n JOIN project_work_doc_documents d ON d.note_id=n.object_id AND d.space_id=n.space_id
      WHERE n.object_id=$1 AND n.space_id=$2 FOR UPDATE OF n`, [noteId, spaceId])).rows[0];
  if (!row) throw new Error("Work document not found");
  return { version: row.version, content: (row.content_json.content as Block[] | undefined) ?? [], doc: row.content_json, records: row.system_blocks_json };
}

/** Writes a document's whole content at the version it was read at. */
export async function writeContent(scope: NoteWriteScope, ctx: ChangeContext, noteId: string, held: LockedDocument, content: Block[], what: Record<string, unknown>): Promise<{ version: number; content: Block[] }> {
  const result = await scope.write({
    spaceId: ctx.spaceId, noteId, expectVersion: held.version, source: ctx.source, runId: ctx.runId, userId: ctx.userId, diff: { work_docs: what },
    content: { kind: "doc", doc: { ...held.doc, type: "doc", content } },
  });
  if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
  return { version: result.note.version, content: (result.note.content_json.content as Block[] | undefined) ?? [] };
}

/** What a document says of its own, by section, in order: not its frame, nor what the system keeps up. */
export function ownSections(held: Pick<LockedDocument, "content" | "records">, only?: ReadonlySet<string>): Array<{ section: string; blocks: Block[] }> {
  const kept = new Set(Object.entries(held.records).flatMap(([key, record]) => key.startsWith("nav:") ? [record.block_id ?? "", ...Object.keys(record.blocks ?? {})] : []));
  const sections: Array<{ section: string; blocks: Block[] }> = [];
  let section = "";
  for (const block of held.content) {
    const level = headingLevel(block);
    if (level !== null && level <= 2) { section = pmBlockText(block).trim(); continue; }
    const id = blockIdOf(block) ?? "";
    if (FRAME_SECTIONS.has(section) || kept.has(id) || pmBlockText(block) === CONCLUSION_PLACEHOLDER || (only && !only.has(id))) continue;
    if (sections.at(-1)?.section !== section) sections.push({ section, blocks: [] });
    sections.at(-1)!.blocks.push(block);
  }
  return sections.filter(item => item.blocks.some(block => pmBlockText(block).trim() || block.type !== "paragraph"));
}

/** `sections` added to a document's own, each at the end of the section of its name, or as a new one. */
export function withSections(content: readonly Block[], sections: ReadonlyArray<{ section: string; blocks: Block[] }>): Block[] {
  let next = [...content];
  for (const { section, blocks } of sections) {
    const range = section ? sectionRange(next, section) : null;
    next = range ? [...next.slice(0, range.end), ...blocks, ...next.slice(range.end)] : [...next, ...(section ? [pm.heading(2, section)] : []), ...blocks];
  }
  return next;
}

/** The records of moved blocks follow them, and the entries behind them name the document they are in now. */
async function moveRecords(db: Queryable, ctx: ChangeContext, from: string, to: string, records: SystemBlocks, blocks: readonly Block[]): Promise<void> {
  const ids = blocks.map(blockIdOf).filter((id): id is string => id !== null && Boolean(records[id]));
  if (!ids.length) return;
  await mergeSystemBlocks(db, ctx.spaceId, to, Object.fromEntries(ids.map(id => [id, records[id]!])));
  await db.query(`UPDATE project_work_doc_documents SET system_blocks_json = system_blocks_json - $3::text[], updated_at=now() WHERE space_id=$1 AND note_id=$2`, [ctx.spaceId, from, ids]);
  await db.query(`UPDATE project_work_doc_entries SET applied_note_id=$4, updated_at=now() WHERE space_id=$1 AND project_id=$2 AND applied_note_id=$3 AND id=ANY($5::varchar[])`,
    [ctx.spaceId, ctx.projectId, from, to, [...new Set(ids.flatMap(id => records[id]!.entry_ids))]]);
}

const linkLine = (before: string, doc: { note_id: string; title: string }, spaceId: string, after = ""): Block =>
  ({ type: "paragraph", content: [{ type: "text", text: before }, pm.link(doc.title, noteHref(spaceId, doc.note_id)), ...(after ? [{ type: "text", text: after }] : [])] });

/** A line under the document's own positioning, where a reader starts. */
function besidePositioning(content: readonly Block[], line: Block): Block[] {
  const range = sectionRange(content, POSITIONING);
  return range ? [...content.slice(0, range.end), line, ...content.slice(range.end)] : [line, ...content];
}

const peersOf = (db: Queryable, ctx: ChangeContext, set: WorkDocSet) => listWorkDocuments(db, ctx.spaceId, ctx.projectId, set.id);

/** Another title for the same document: its number and date stay, and a required one keeps its short word. `byPerson`: the name is theirs and kept as given. */
export async function renameDocument(scope: NoteWriteScope, ctx: ChangeContext, set: WorkDocSet, doc: WorkDocRow, wanted: string, byPerson = false): Promise<Restructured<{ title: string }>> {
  if (doc.status !== "active") return refuse("document_deprecated");
  const now = parseWorkDocTitle(doc.title);
  const asked = readRequestedTitle(wanted, now.ok ? now.shortWord : "记录", byPerson, set.name ? [set.name] : []);
  const word = REQUIRED_SLOTS.includes(doc.slot_code) && now.ok ? now.shortWord : asked.word;
  const dated = now.ok && now.form === "parallel" ? now.date : asked.date;
  if (doc.slot_code === "P" && !dated) return refuse("invalid_title");
  const version = asked.version ?? (now.ok && now.form === "numbered" && now.shortWord === word ? now.version : null);
  const title = composeTitle(doc.slot_code, { word, description: asked.description, date: dated }, version).normalized;
  if (title === doc.title) return refuse("unchanged");
  if ((await peersOf(scope.db, ctx, set)).some(peer => peer.note_id !== doc.note_id && peer.status === "active" && !peer.superseded && peer.title === title)) return refuse("title_taken");
  await renameWorkDocument(scope, { spaceId: ctx.spaceId, noteId: doc.note_id, title, userId: ctx.userId });
  await recordChange(scope.db, ctx, "rename", doc.note_id, { from: doc.title, to: title });
  return { ok: true, title };
}

/** Files a document among the set's deprecated ones (95–99): kept whole, marked, and named as such in the index. */
export async function deprecateDocument(scope: NoteWriteScope, ctx: ChangeContext, set: WorkDocSet, doc: WorkDocRow): Promise<Restructured<{ slot: string; title: string }>> {
  if (doc.status === "deprecated") return refuse("document_deprecated");
  // One that gave its place to another is not the one the Project always keeps.
  if (REQUIRED_SLOTS.includes(doc.slot_code) && !doc.superseded) return refuse("document_required");
  const { db } = scope;
  const slot = nextDeprecatedSlot(await peersOf(db, ctx, set));
  const title = deprecatedTitle(slot, doc.title).normalized, was = parseWorkDocTitle(doc.title);
  await renameWorkDocument(scope, { spaceId: ctx.spaceId, noteId: doc.note_id, title, userId: ctx.userId });
  await db.query(`UPDATE project_work_doc_documents SET status='deprecated', slot_code=$3, group_number=NULL, updated_at=now() WHERE space_id=$1 AND note_id=$2`, [ctx.spaceId, doc.note_id, slot]);
  // Its new number files it among the 95+ documents in the folder's reading order; nothing else moves.
  if (set.folderId) await placeInReadingOrder(db, ctx.spaceId, set.folderId, doc.note_id);
  await recordChange(db, ctx, "deprecate", doc.note_id, { from: doc.title, to: title, slot: doc.slot_code, group: doc.group_number, ...(was.ok && was.form === "parallel" ? { date: was.date } : {}) });
  return { ok: true, slot, title };
}

/**
 * Gathers one document into another of the same set. Every block moves to the
 * section of its name; the document left behind keeps its frame, says where
 * its content went, and is deprecated as a trace. Its history has the whole text.
 */
export async function mergeDocuments(scope: NoteWriteScope, ctx: ChangeContext, set: WorkDocSet, from: WorkDocRow, into: WorkDocRow): Promise<Restructured> {
  if (from.note_id === into.note_id || from.collection_id !== into.collection_id) return refuse("different_directory");
  if (from.status !== "active" || into.status !== "active") return refuse("document_deprecated");
  if (REQUIRED_SLOTS.includes(from.slot_code) || slotKind(from.slot_code) === "group_lead") return refuse("document_required");
  const [first, second] = [from, into].sort((a, b) => a.note_id < b.note_id ? -1 : 1);
  await lockDocument(scope.db, ctx.spaceId, first!.note_id); await lockDocument(scope.db, ctx.spaceId, second!.note_id);
  const source = await lockDocument(scope.db, ctx.spaceId, from.note_id), target = await lockDocument(scope.db, ctx.spaceId, into.note_id);
  const sections = ownSections(source), moved = new Set(sections.flatMap(item => item.blocks));
  await writeContent(scope, ctx, into.note_id, target, withSections(target.content, sections), { merged_from: from.note_id });
  const left = source.content.filter((block, i) => !moved.has(block) && !(headingLevel(block) !== null && sections.some(item => item.section === pmBlockText(block).trim()) && i > 0));
  await writeContent(scope, ctx, from.note_id, source, besidePositioning(left, linkLine("本文内容已并入 ", into, ctx.spaceId, "，这里只作留痕，原文见本文的历史版本。")), { merged_into: into.note_id });
  await moveRecords(scope.db, ctx, from.note_id, into.note_id, source.records, [...moved]);
  await recordChange(scope.db, ctx, "merge", into.note_id, { from: from.note_id, from_title: from.title, into_title: into.title, blocks: moved.size });
  return deprecateDocument(scope, { ...ctx, requestKey: null }, set, from);
}

/** Moves the named blocks of a document to a new one in the same group; each names the other. */
export async function splitDocument(scope: NoteWriteScope, ctx: ChangeContext, set: WorkDocSet, doc: WorkDocRow, blockIds: readonly string[], wanted: string, byPerson = false): Promise<Restructured<{ note_id: string }>> {
  if (doc.status !== "active") return refuse("document_deprecated");
  const held = await lockDocument(scope.db, ctx.spaceId, doc.note_id);
  const sections = ownSections(held, new Set(blockIds)), moved = new Set(sections.flatMap(item => item.blocks));
  if (!moved.size || moved.size !== new Set(blockIds).size) return refuse("passage_not_found");
  if (moved.size === ownSections(held).flatMap(item => item.blocks).length) return refuse("nothing_left");
  const placer = await WorkDocsPlacer.open(scope, set, ctx.runId);
  const place = await placer.place({ noteId: null, title: wanted, byPerson, group: doc.group_number, stage: null, positioning: null, section: null }, []);
  if (!placer.created) return refuse("title_taken");
  const made = placer.active(place.noteId)!, target = await lockDocument(scope.db, ctx.spaceId, made.note_id);
  await writeContent(scope, ctx, made.note_id, target, besidePositioning(withSections(target.content, sections), linkLine("拆自 ", doc, ctx.spaceId)), { split_from: doc.note_id });
  const first = held.content.findIndex(block => moved.has(block));
  const left = held.content.flatMap((block, i) => i === first ? [linkLine("这部分内容已拆分到 ", made, ctx.spaceId)] : moved.has(block) ? [] : [block]);
  await writeContent(scope, ctx, doc.note_id, held, left, { split_into: made.note_id });
  await moveRecords(scope.db, ctx, doc.note_id, made.note_id, held.records, [...moved]);
  await recordChange(scope.db, ctx, "split", doc.note_id, { into: made.note_id, into_title: made.title, blocks: moved.size });
  return { ok: true, note_id: made.note_id };
}

export interface DirectoryRequest {
  name: string | null; goal: string | null; acceptance: string | null;
  documents: ReadonlyArray<{ doc: WorkDocRow; overview: string | null }>;
}
/** One of the three conditions, with the passages or records that show it. */
interface Condition { met: boolean; evidence: string; refs: readonly string[] }
export interface DirectoryGrounds {
  own_goal: Condition; sustained: Condition; outgrown: Condition;
  /** Which later passage builds on which earlier one. */
  rests_on: ReadonlyArray<{ ref: string; on_ref: string }>;
  /** The documents the organiser was given, where what it points at has to be. */
  given: readonly WorkDocRow[];
}

/** What a passage or a record rests on: the words, the turns they were said in and when. */
interface Said { notes: Set<string>; text: string; turns: Set<string>; /** The moments it was said, to the microsecond, in a form that sorts. */ from: string; to: string; entries: string[] }

const SAID_AT = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

async function lookUp(db: Queryable, ctx: ChangeContext, given: readonly WorkDocRow[], refs: ReadonlySet<string>): Promise<Map<string, Said>> {
  const behind = new Map<string, { notes: Set<string>; text: string; entries: string[]; run: string | null }>();
  for (const doc of given) {
    const blocks = new Map(((doc.content_json.content as Block[] | undefined) ?? []).map(block => [blockIdOf(block), block]));
    for (const [id, record] of Object.entries(doc.system_blocks_json)) {
      const block = blocks.get(id);
      if (!block) continue;
      if (refs.has(id)) behind.set(id, { notes: new Set([doc.note_id]), text: pmBlockText(block), entries: record.entry_ids, run: record.run_id ?? null });
      for (const entry of record.entry_ids) if (refs.has(entry)) {
        const known = behind.get(entry) ?? { notes: new Set<string>(), text: "", entries: [entry], run: null };
        behind.set(entry, { ...known, notes: known.notes.add(doc.note_id) });
      }
    }
  }
  // A question and its answer are one turn, whichever of them the record was taken from.
  const turns = new Map((await db.query<{ id: string; turn: string; at: string; text: string }>(
    `SELECT e.id, COALESCE(e.source_run_id, CASE WHEN m.role='user' THEN m.id ELSE m.parent_message_id END, e.source_message_id, e.id) AS turn, ${SAID_AT("COALESCE(e.source_occurred_at, e.created_at)")} AS at, concat_ws(E'\n', e.summary, e.detail) AS text
       FROM project_work_doc_entries e LEFT JOIN messages m ON m.id=e.source_message_id AND m.space_id=e.space_id
      WHERE e.space_id=$1 AND e.project_id=$2 AND e.id=ANY($3::varchar[])
     UNION ALL SELECT r.id, r.id, ${SAID_AT("r.created_at")}, '' FROM runs r WHERE r.space_id=$1 AND r.id=ANY($4::varchar[])`,
    [ctx.spaceId, ctx.projectId, [...new Set([...behind.values()].flatMap(item => item.entries))], [...behind.values()].flatMap(item => item.run ?? [])])).rows.map(row => [row.id, row]));
  const found = new Map<string, Said>();
  for (const [ref, item] of behind) {
    const said = [...item.entries, ...(item.run ? [item.run] : [])].flatMap(id => turns.get(id) ?? []);
    if (!said.length) continue;
    const times = said.map(row => row.at).sort();
    found.set(ref, { notes: item.notes, text: [item.text, ...said.map(row => row.text)].join("\n"), turns: new Set(said.map(row => row.turn)), from: times[0]!, to: times.at(-1)!, entries: item.entries });
  }
  return found;
}

/**
 * Whether work really outgrew the main documents. All three conditions must be
 * said to hold and be borne out by the documents themselves: the goal and the
 * acceptance by where they were said, with no figure of their own; the work
 * over several turns by a passage said wholly after the one it builds on, in
 * another turn, both in the documents that move; and what no longer fits by a
 * passage of every document that moves.
 * How many turns, days, words or documents there are neither opens a directory
 * nor keeps one from opening. Null when anything is not borne out.
 */
async function borneOut(db: Queryable, ctx: ChangeContext, request: DirectoryRequest, grounds: DirectoryGrounds): Promise<{ entry_ids: string[] } | null> {
  const { own_goal, sustained, outgrown, rests_on } = grounds;
  if (![own_goal, sustained, outgrown].every(item => item.met && item.evidence.trim().length >= 4)) return null;
  if (!own_goal.refs.length || !rests_on.length || !outgrown.refs.length) return null;
  const refs = new Set([...own_goal.refs, ...sustained.refs, ...outgrown.refs, ...rests_on.flatMap(link => [link.ref, link.on_ref])]);
  const said = await lookUp(db, ctx, grounds.given, refs);
  if ([...refs].some(ref => !said.has(ref))) return null;
  const moving = new Set(request.documents.map(({ doc }) => doc.note_id)), moves = (ref: string) => [...said.get(ref)!.notes].some(id => moving.has(id));
  const named = specifics(own_goal.refs.map(ref => said.get(ref)!.text).join("\n"));
  if ([...specifics(`${request.goal}\n${request.acceptance}`)].some(figure => !named.has(figure))) return null;
  const builds = rests_on.every(({ ref, on_ref }) => {
    const later = said.get(ref)!, earlier = said.get(on_ref)!;
    return moves(ref) && moves(on_ref) && ![...later.turns].some(turn => earlier.turns.has(turn)) && later.from > earlier.to;
  });
  if (!builds || !outgrown.refs.every(moves)) return null;
  // Each document goes for what of it no longer fits. That something builds on it shows the work went on, not that.
  const shown = new Set(outgrown.refs.flatMap(ref => [...said.get(ref)!.notes]));
  if ([...moving].some(id => !shown.has(id))) return null;
  return { entry_ids: [...new Set([...said.values()].flatMap(item => item.entries))] };
}

/**
 * The groups the moved documents were in, numbered from 1 in their order, each
 * as it stood: open or closed, on what grounds, and how it is written. One
 * builds on another only where it did, also through a group that stays behind.
 */
export function carriedGroups(main: readonly WorkDocGroup[], numbers: readonly number[]): WorkDocGroup[] {
  const order = [...main].sort((a, b) => a.number - b.number);
  const upstream = (number: number): number[] => {
    const at = order.findIndex(group => group.number === number);
    return order[at]?.depends_on ?? (at > 0 ? [order[at - 1]!.number] : []);
  };
  const carried = (number: number, seen: Set<number>): number[] => upstream(number).flatMap(n => {
    if (seen.has(n)) return [];
    seen.add(n);
    return numbers.includes(n) ? [numbers.indexOf(n) + 1] : carried(n, seen);
  });
  return numbers.map((number, i) => {
    const group = order.find(item => item.number === number) ?? { number, title: `第 ${i + 1} 组`, status: "open" as const };
    return { ...group, number: i + 1, depends_on: [...new Set(carried(number, new Set([number])))].sort((a, b) => a - b) };
  });
}

/**
 * Opens a directory of its own inside the Project's documents and moves the
 * detail of the named documents there. Each keeps its place, number, id, links
 * and history in the main set and becomes an overview that leads to the detail;
 * the detail names it back. Without `grounds` a person asked for it in words,
 * which stands in for the three conditions.
 */
export async function openDirectory(scope: NoteWriteScope, ctx: ChangeContext, main: WorkDocSet, request: DirectoryRequest, grounds: DirectoryGrounds | null = null): Promise<WorkDocSet | null> {
  const { db } = scope, { documents } = request;
  const name = directoryName(request.name);
  if (!name || !request.goal?.trim() || !request.acceptance?.trim() || main.id !== null) return null;
  if (!documents.every(({ doc }) => doc.collection_id === null && doc.status === "active" && doc.group_number !== null && slotKind(doc.slot_code) !== "group_lead" && documentBasis(doc) !== null)) return null;
  const sources = [...new Set(documents.map(({ doc }) => doc.group_number!))].sort((a, b) => a - b);
  // A directory has eight groups at most, and none of what was named is left out unsaid.
  if (sources.length > MAX_GROUP) return null;
  const proof = grounds && documents.length ? await borneOut(db, ctx, request, grounds) : null;
  if (grounds && !proof) return null;
  if (sameWords(name, WORK_DOCS_FOLDER_NAME) || (await listDirectories(db, ctx.spaceId, ctx.projectId)).some(set => sameWords(set.name ?? "", name))) return null;
  const id = randomUUID(), groups = carriedGroups(main.groups, sources);
  const evidence = grounds && { own_goal: grounds.own_goal.evidence, sustained: grounds.sustained.evidence, outgrown: grounds.outgrown.evidence, rests_on: grounds.rests_on, entry_ids: proof!.entry_ids };
  await db.query(
    `INSERT INTO project_work_doc_collections (id, space_id, project_id, name, goal, acceptance, groups_json, evidence_json, created_by_user_id, created_by_run_id, created_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,'[]'::jsonb,$7::jsonb,$8,$9,clock_timestamp(),clock_timestamp())`,
    [id, ctx.spaceId, ctx.projectId, name, request.goal, request.acceptance, evidence && JSON.stringify(evidence), ctx.userId, ctx.runId]);
  let set: WorkDocSet = { spaceId: ctx.spaceId, projectId: ctx.projectId, id, name, goal: request.goal, acceptance: request.acceptance, folderId: null, groups };
  if (groups.length) await saveGroups(db, set, groups);
  set = { ...set, folderId: (await ensureWorkDocsStructure(scope, set, ctx.runId)).folderId };
  await recordChange(db, ctx, "open_directory", null, { directory: id, name, documents: documents.map(({ doc }) => doc.note_id), asked: !grounds });
  for (const { doc, overview } of documents) await moveToDirectory(scope, { ...ctx, requestKey: null }, set, doc, overview, sources.indexOf(doc.group_number!) + 1);
  return set;
}

/** Copies a document's whole detail into a directory of its own and leaves the overview and the way there. */
async function moveToDirectory(scope: NoteWriteScope, ctx: ChangeContext, set: WorkDocSet, doc: WorkDocRow, overview: string | null, group: number): Promise<void> {
  const held = await lockDocument(scope.db, ctx.spaceId, doc.note_id);
  const sections = ownSections(held), moved = sections.flatMap(item => item.blocks);
  const title = parseWorkDocTitle(doc.title);
  const placer = await WorkDocsPlacer.open(scope, set, ctx.runId);
  const place = await placer.place({ noteId: null, title: doc.title.replace(/^\d{2,3}\.\s*/u, ""), byPerson: true, group, stage: null, positioning: title.ok ? `${title.description}（从项目主文档迁来的完整内容）。` : null, section: null }, []);
  const made = placer.active(place.noteId)!, target = await lockDocument(scope.db, ctx.spaceId, made.note_id);
  await writeContent(scope, ctx, made.note_id, target, besidePositioning(withSections(target.content, sections), linkLine("概述与原编号见 ", doc, ctx.spaceId)), { moved_from: doc.note_id });
  const frame = held.content.filter((_, i) => [POSITIONING, USAGE].some(section => { const range = sectionRange(held.content, section); return range && i >= range.start - 1 && i < range.end; }));
  const said = overview?.trim() || doc.system_blocks_json["nav:gist"]?.text || pmBlockText(moved.find(block => block.type === "paragraph" && pmBlockText(block).trim()) ?? {}).slice(0, 200);
  const written = await writeContent(scope, ctx, doc.note_id, held, [...frame, pm.heading(2, "概述"), pm.paragraph(said), linkLine("完整内容、后续进展与依据见 ", made, ctx.spaceId)], { moved_to: made.note_id });
  await moveRecords(scope.db, ctx, doc.note_id, made.note_id, held.records, moved);
  // The overview says what the detail does: what is taken out of the one is taken out of the other.
  const kept = written.content.find((block, i) => pmBlockText(block) === said && headingLevel(written.content[i - 1] ?? {}) !== null && pmBlockText(written.content[i - 1]!) === "概述");
  if (kept && blockIdOf(kept)) await mergeSystemBlocks(scope.db, ctx.spaceId, doc.note_id, { [blockIdOf(kept)!]: { hash: blockHash(kept), entry_ids: [], ...(ctx.runId ? { run_id: ctx.runId } : {}), based_on: [made.note_id] } });
  await mergeSystemBlocks(scope.db, ctx.spaceId, doc.note_id, { "nav:gist": { hash: documentBasis({ content_json: { content: written.content } }) ?? "", entry_ids: [], text: said.slice(0, 120) } });
  await recordChange(scope.db, ctx, "move", doc.note_id, { to: made.note_id, directory: set.id, to_title: made.title, blocks: moved.length });
}

/** A request's key, bound to who made it in which turn: the same words asked twice in one turn are one request. */
export const requestKeyOf = (parts: readonly unknown[]): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
