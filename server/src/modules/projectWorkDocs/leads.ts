import { createHash } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import type { NoteWriteScope } from "../knowledge/noteWriter.js";
import { OVERVIEW_SECTION, SUMMARY_SECTION, pm, slotKind } from "./method/betterNotesMethod.js";
import {
  blockHash, blockIdOf, currentBlockHashes, documentBasis, headingLevel, listWorkDocuments, mergeSystemBlocks, sectionRange, updatableSystemBlock, type SystemBlocks, type WorkDocRow,
} from "./documents.js";
import { untouchedSystemBlocks } from "./navigation.js";
import { inPlace } from "./places.js";
import { lostInRewording } from "./reword.js";
import type { WorkDocSet } from "./sets.js";
import { workDocBlocks } from "./taskReferences.js";

/**
 * Keeps a group's lead (`X0`) true to its documents. Each document in a group
 * carries one line on what it says (`nav:gist`), listed in the lead's overview
 * by `syncNavigation`; the lead's synthesis (`nav:summary`) is written from all
 * of them. Both remember what they were written from, so a document added or
 * changed since — by the organiser or by a person — makes just these due again,
 * at the next organisation, with new records or without. A synthesis a person
 * changed is reworded only when nothing they said is lost; otherwise it stays
 * and the system's own stands beside it.
 */

type Block = Record<string, unknown>;
const GIST = "nav:gist", SUMMARY = "nav:summary", RETIRED = "nav:retired";
const GIST_CHARS = 120;
/** What one organisation is asked to catch up on besides what it writes itself; the rest is asked for the next time. */
const DUE_GISTS = 20, DUE_SUMMARIES = 3;

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The documents a group's lead speaks for. */
const members = (docs: readonly WorkDocRow[], group: number) => docs.filter(doc => doc.status === "active" && doc.group_number === group && slotKind(doc.slot_code) !== "group_lead");

/** What a group's documents say together; null while none says anything. */
function groupBasis(docs: readonly WorkDocRow[], group: number): string | null {
  const said = members(docs, group).map(doc => [doc.note_id, documentBasis(doc)] as const).filter(([, basis]) => basis !== null).sort(([a], [b]) => a.localeCompare(b));
  return said.length ? digest(said) : null;
}

const leadOf = (docs: readonly WorkDocRow[], group: number) => docs.find(doc => doc.status === "active" && doc.slot_code === `${group}0`);

/** What each document said when the organiser was asked, so a line or synthesis written from older words is known to be. */
export type LeadBases = Record<string, string>;

/**
 * The documents a pass keeps leads up from. One without anybody's own content
 * knows nothing of what is held: a lead everybody reads speaks only for what
 * everybody reads. One with a person's own keeps up only leads held for them.
 * A lead that gave its place away is kept up by neither (`places.ts`).
 */
export function leadView(docs: readonly WorkDocRow[], held: ReadonlySet<string>, own: boolean): WorkDocRow[] {
  return docs.filter(doc => inPlace(doc, held.has(doc.note_id)) && (own ? slotKind(doc.slot_code) !== "group_lead" || held.has(doc.note_id) : !held.has(doc.note_id)));
}

/** What the leads lack: documents without a line on what they say now, and groups whose synthesis predates their documents. */
export function leadsDue(all: readonly WorkDocRow[], sets: ReadonlyArray<Pick<WorkDocSet, "id" | "groups">>): { bases: LeadBases; gists: string[]; summaries: Array<{ collection_id: string | null; group: number }> } {
  const of = (set: string | null) => all.filter(doc => doc.collection_id === set);
  const detail = sets.flatMap(set => set.groups.flatMap(group => members(of(set.id), group.number))).map(doc => ({ doc, basis: documentBasis(doc) })).filter((item): item is { doc: WorkDocRow; basis: string } => item.basis !== null);
  return {
    bases: Object.fromEntries(detail.map(({ doc, basis }) => [doc.note_id, basis])),
    gists: detail.filter(({ doc, basis }) => doc.system_blocks_json[GIST]?.hash !== basis).map(({ doc }) => doc.note_id).slice(0, DUE_GISTS),
    // The present stage first.
    summaries: sets.flatMap(set => { const docs = of(set.id); return [...set.groups].reverse().map(group => group.number)
      .filter(group => { const basis = groupBasis(docs, group); return basis !== null && leadOf(docs, group)?.system_blocks_json[SUMMARY]?.hash !== basis; }).map(group => ({ collection_id: set.id, group })); }).slice(0, DUE_SUMMARIES),
  };
}

export interface LeadAnswer { gists: Array<{ document_id: string | null; new_document_title: string | null; text: string }>; group_summaries: Array<{ collection_id: string | null; group: number; markdown: string }> }

const plainLine = (value: string) => {
  const line = value.replace(/\[([^\]\n]*)\]\([^)\n]*\)/gu, "$1").replace(/[*_`#|]/gu, "").replace(/\s+/gu, " ").trim();
  return [...line].length > GIST_CHARS ? `${[...line].slice(0, GIST_CHARS - 1).join("")}…` : line;
};

/**
 * Records the lines the organiser gave, before the navigation lists them.
 * `before`: the documents as they stood when this result was applied. One that
 * said something else by then than when the organiser read it (a person wrote
 * in it meanwhile) takes the line but stays due.
 */
export async function recordGists(db: Queryable, input: { spaceId: string; projectId: string; answer: LeadAnswer; bases: LeadBases; before: readonly WorkDocRow[]; writable: ReadonlySet<string>; created: ReadonlyMap<string, string> }): Promise<void> {
  if (!input.answer.gists.length) return;
  const docs = await listWorkDocuments(db, input.spaceId, input.projectId, "all");
  const before = new Map(input.before.map(doc => [doc.note_id, documentBasis(doc)]));
  for (const gist of input.answer.gists) {
    const doc = docs.find(item => item.note_id === (gist.document_id ?? input.created.get(gist.new_document_title ?? "")));
    const text = plainLine(gist.text);
    if (!doc || !text || !input.writable.has(doc.note_id) || doc.status !== "active" || doc.group_number === null || slotKind(doc.slot_code) === "group_lead") continue;
    const read = !before.has(doc.note_id) || (before.get(doc.note_id) ?? null) === (input.bases[doc.note_id] ?? null);
    await mergeSystemBlocks(db, input.spaceId, doc.note_id, { [GIST]: { hash: read ? documentBasis(doc) ?? "" : "", entry_ids: [], text } });
  }
}

/**
 * Writes the syntheses the organiser gave into their leads: in place over the
 * system's own while nobody changed it, at the head of a section that has none.
 * One a person changed is reworded in place only when nothing they said is lost
 * (`lostInRewording`); otherwise their text stays and the system's own goes
 * after it, where it is kept up from then on. One they removed is not written again.
 */
export async function writeSummaries(scope: NoteWriteScope, input: {
  spaceId: string; projectId: string; runId: string; answer: LeadAnswer; bases: LeadBases; before: readonly WorkDocRow[]; writable: ReadonlySet<string>;
  /** The documents held for one person, and whether this pass is one with their content (`leadView`). */
  held: ReadonlySet<string>; own: boolean;
}): Promise<{ written: number }> {
  const { db } = scope;
  const counts = { written: 0 };
  for (const summary of input.answer.group_summaries) {
    const docs = leadView(await listWorkDocuments(db, input.spaceId, input.projectId, summary.collection_id), input.held, input.own);
    const lead = leadOf(docs, summary.group), basis = groupBasis(docs, summary.group);
    if (!lead || !basis || !input.writable.has(lead.note_id)) continue;
    const read = members(leadView(input.before.filter(doc => doc.collection_id === summary.collection_id), input.held, input.own), summary.group).every(doc => (documentBasis(doc) ?? undefined) === input.bases[doc.note_id]);
    const blocks = (await workDocBlocks(db, input.spaceId, input.projectId, summary.markdown)).filter(block => headingLevel(block) === null && pmBlockText(block).trim());
    if (!blocks.length) continue;
    await db.query("SELECT id FROM space_objects WHERE space_id=$1 AND id=$2 FOR UPDATE", [input.spaceId, lead.note_id]);
    const row = (await db.query<{ version: number; content_json: Block; system_blocks_json: SystemBlocks }>(
      `SELECT n.version, n.content_json, d.system_blocks_json FROM notes n JOIN project_work_doc_documents d ON d.note_id=n.object_id AND d.space_id=n.space_id
        WHERE n.object_id=$1 AND n.space_id=$2 FOR UPDATE OF n`, [lead.note_id, input.spaceId])).rows[0]!;
    const content = (row.content_json.content as Block[] | undefined) ?? [];
    const recorded = row.system_blocks_json[SUMMARY]?.blocks ?? {}, ids = Object.keys(recorded);
    const range = sectionRange(content, SUMMARY_SECTION);
    const present = content.filter(block => ids.includes(blockIdOf(block) ?? ""));
    const keep = (kept: Record<string, string>) => mergeSystemBlocks(db, input.spaceId, lead.note_id, { [SUMMARY]: { hash: read ? basis : "", entry_ids: [], blocks: kept } });
    // A person took it out.
    if (ids.length && !present.length) { await keep(recorded); continue; }
    const own = present.filter(block => recorded[blockIdOf(block)!] === blockHash(block));
    // Without a record, what stands there is somebody's: a person's, or facts organised there earlier, which stay beside the synthesis.
    const inSection = range ? content.slice(range.start, range.end).filter(block => pmBlockText(block).trim() && !updatableSystemBlock(row.system_blocks_json[blockIdOf(block) ?? ""])) : [];
    const system = ids.length ? new Set<string>() : await untouchedSystemBlocks(db, input.spaceId, lead.note_id, inSection);
    const theirs = ids.length ? present.filter(block => !own.includes(block)) : inSection.filter(block => !system.has(blockIdOf(block) ?? ""));
    if (own.length === blocks.length && own.every((block, i) => blockHash(block) === blockHash(blocks[i]!))) { await keep(Object.fromEntries(own.map(block => [blockIdOf(block)!, blockHash(block)]))); continue; }
    const replaced = theirs.length && lostInRewording(theirs, blocks).length === 0 ? [...own, ...theirs] : own;
    const drop = new Set(replaced);
    const overview = content.findIndex(block => headingLevel(block) !== null && pmBlockText(block).trim() === OVERVIEW_SECTION);
    const after = theirs.length && !replaced.length ? content.indexOf(theirs.at(-1)!) + 1 : null;
    const at = after ?? (replaced.length ? Math.min(...replaced.map(block => content.indexOf(block))) : range?.start ?? (overview < 0 ? content.length : overview));
    const head = range || replaced.length ? [] : [pm.heading(2, SUMMARY_SECTION)];
    const result = await scope.write({
      spaceId: input.spaceId, noteId: lead.note_id, expectVersion: row.version, source: "ai_work_docs", runId: input.runId, userId: null, diff: { work_docs: { lead: "summary", block_count: blocks.length } },
      content: { kind: "doc", doc: { ...row.content_json, type: "doc", content: [...content.slice(0, at), ...head, ...blocks, ...content.slice(at).filter(block => !drop.has(block))] } },
    });
    if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
    const written = ((result.note.content_json.content as Block[] | undefined) ?? []).slice(at + head.length, at + head.length + blocks.length);
    await keep(Object.fromEntries(written.map(block => [blockIdOf(block)!, blockHash(block)])));
    counts.written++;
  }
  return counts;
}

/** A person took a synthesis an earlier release suggested: word for word, the system keeps it up from there; reworded, it is theirs. */
export async function settleSummary(db: Queryable, spaceId: string, noteId: string, blockIds: readonly string[], verbatim: boolean): Promise<void> {
  const row = (await db.query<{ content_json: Block; system_blocks_json: SystemBlocks }>(
    `SELECT n.content_json, d.system_blocks_json FROM notes n JOIN project_work_doc_documents d ON d.note_id=n.object_id AND d.space_id=n.space_id WHERE n.space_id=$1 AND n.object_id=$2`, [spaceId, noteId])).rows[0];
  if (!row) return;
  const blocks = verbatim ? currentBlockHashes(row.content_json, blockIds) as Record<string, string> : {};
  await mergeSystemBlocks(db, spaceId, noteId, { [SUMMARY]: { hash: row.system_blocks_json[SUMMARY]?.hash ?? "", entry_ids: [], blocks } });
}

/**
 * Earlier organisers, having no overview list, wrote one as a Markdown table
 * into a paragraph, which no Note renders and nothing kept up to date. Only
 * that one is taken out of a lead: under an overview heading of the system's,
 * while nobody touched the table or the heading, with its source line and the
 * heading left empty; the document's history keeps it. The entries behind it
 * still hold.
 */
export async function retireTables(scope: NoteWriteScope, input: { spaceId: string; projectId: string; runId: string; writable: ReadonlySet<string> }): Promise<void> {
  for (const doc of await listWorkDocuments(scope.db, input.spaceId, input.projectId, "all")) {
    if (doc.status !== "active" || slotKind(doc.slot_code) !== "group_lead" || !input.writable.has(doc.note_id) || !doc.system_blocks_json["nav:overview"]?.items?.length) continue;
    const content = (doc.content_json.content as Block[] | undefined) ?? [], records = doc.system_blocks_json;
    const isTable = (block: Block) => { const record = records[blockIdOf(block) ?? ""]; return block.type === "paragraph" && updatableSystemBlock(record) && record!.hash === blockHash(block) && /^\s*\|.*\|\s*:?-{3,}/su.test(pmBlockText(block)); };
    const headingOf = (block: Block) => content.slice(0, content.indexOf(block)).reverse().find(item => headingLevel(item) !== null);
    const found = content.filter(isTable).flatMap(table => { const heading = headingOf(table); return heading && pmBlockText(heading).includes("速览") ? [{ table, heading }] : []; });
    const asWritten = await untouchedSystemBlocks(scope.db, input.spaceId, doc.note_id, found.map(item => item.heading));
    const tables = found.filter(item => asWritten.has(blockIdOf(item.heading) ?? "")).map(item => item.table);
    if (!tables.length) continue;
    const lines = content.filter((block, i) => i > 0 && tables.includes(content[i - 1]!) && pmBlockText(block).startsWith("来源："));
    const untouched = await untouchedSystemBlocks(scope.db, input.spaceId, doc.note_id, lines);
    const drop = new Set([...tables, ...lines.filter(block => untouched.has(blockIdOf(block) ?? ""))]);
    const left = content.filter(block => !drop.has(block));
    const emptied = new Set(left.filter((block, i) => headingLevel(block) !== null && asWritten.has(blockIdOf(block) ?? "") && drop.has(content[content.indexOf(block) + 1]!) && (i === left.length - 1 || (headingLevel(left[i + 1]!) ?? 99) <= headingLevel(block)!)));
    const result = await scope.write({
      spaceId: input.spaceId, noteId: doc.note_id, expectVersion: doc.version, source: "ai_work_docs", runId: input.runId, userId: null, diff: { work_docs: { lead: "table_retired", block_count: tables.length } },
      content: { kind: "doc", doc: { ...doc.content_json, type: "doc", content: left.filter(block => !emptied.has(block)) } },
    });
    if (result.outcome !== "written") throw new Error("Work document changed while it was locked");
    await mergeSystemBlocks(scope.db, input.spaceId, doc.note_id, { [RETIRED]: { hash: "", entry_ids: [], items: [...new Set([...records[RETIRED]?.items ?? [], ...tables.flatMap(block => records[blockIdOf(block)!]!.entry_ids)])] } });
  }
}

/** Entries whose paragraph the system took out as superseded by a list it keeps: gone from the text, not from force. */
export const retiredEntryIds = (docs: readonly WorkDocRow[]): Set<string> => new Set(docs.flatMap(doc => doc.system_blocks_json[RETIRED]?.items ?? []));
