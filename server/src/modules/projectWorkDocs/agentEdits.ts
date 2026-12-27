import { WorkDocsEditInputSchema, WorkDocsSettleInputSchema, type WorkDocRestriction, type WorkDocsEditInput } from "@rainver/protocol";
import { HttpError, withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import { withNoteWrites, type NoteWriteScope } from "../knowledge/noteWriter.js";
import { PgKnowledgeRepository } from "../knowledge/repository.js";
import { pmBlockText } from "../knowledge/noteDocument.js";
import { UNKNOWN_AUDIENCE } from "../plugins/dataAccess.js";
import { ATTENDED_TRIGGER_ORIGINS } from "../policy/decisionCore.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";
import { MAIL_NOT_SHARED, foremost, turnAdmission, turnMoment, type HeldSource } from "./admission.js";
import { audienceForReaders, isDispatchedTaskRun, outputReaders, ownDirectConversation, projectConversation, runReaders } from "./audience.js";
import { candidatesOf, resolveDirectory, resolveDocument, type DocumentProblem } from "./documentRefs.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { heldBy, holdDocuments, mergeSources, unreleasedSources } from "./documentSources.js";
import { blockHash, blockIdOf, documentsReadableByAll, headingLevel, listAgentWorkDocuments, listWorkDocuments, mergeSystemBlocks, noteHref, sectionRange, type WorkDocRow } from "./documents.js";
import { ENTRY_COLUMNS, type WorkDocEntryRow } from "./entries.js";
import { lockWorkDocsAuthority, WORK_DOCS_CAPABILITIES } from "./jobAuthority.js";
import { DIRECTORIES_SECTION, FRAME_SECTIONS, GOAL_SECTION, GROUP_MAP_SECTION, GUIDE_SECTION, INDEX_SECTION, OVERVIEW_SECTION, POSITIONING, SUMMARY_SECTION, USAGE, isCalendarDate, pm, slotKind } from "./method/betterNotesMethod.js";
import { ensureStructure, syncNavigation } from "./navigation.js";
import { resolveEntry } from "./operations.js";
import { DEFAULT_SECTION, WorkDocsPlacer } from "./placement.js";
import {
  deprecateDocument, lockDocument, mergeDocuments, openDirectory, ownSections, recordChange, renameDocument, requestKeyOf, splitDocument, writeContent, type ChangeContext, type LockedDocument, type Restructured,
} from "./restructure.js";
import { loadWorkDocSettings } from "./settings.js";
import { loadSets, type WorkDocSet } from "./sets.js";
import { workDocBlocks } from "./taskReferences.js";

/**
 * What an Agent does to the documents because the person asked for exactly
 * that, in the turn they asked it: they named the material and the target, so
 * it is written at once, without a preview, as their own edit. The person's
 * present instruction is what allows it, so it needs a turn they set going and
 * their own write access, and it carries no more than they may give: another
 * person's content, mail its owner has not allowed the Project, and anything
 * marked confidential are refused, with what would allow them. Every change is
 * one version of the document's own history and one line on record.
 */
type Outcome = Record<string, unknown> & { ok: boolean };
type Block = Record<string, unknown>;

/** Ends the request with nothing written. */
class Refused extends Error {
  constructor(readonly reason: string, message: string, readonly detail: Record<string, unknown> = {}) { super(message); }
}

const RECOVERY: Record<WorkDocRestriction, string> = {
  mail_not_shared: `${MAIL_NOT_SHARED} Then ask again. Text that rests on none of it can be written by itself.`,
  private_source: "This text may rest on another person's private content; only they can allow it.",
  confidential: "This text may rest on what was marked confidential. The person can lift the mark, or ask for the rest without it.",
  source_unresolved: "Where part of this conversation's content came from cannot be determined, so it cannot be written to the Project. In a new conversation, or with the person's own words, it can.",
  conversation_audience: "Others read this conversation and not all of them read the Project's documents the same way, so its words cannot be put there. The person can ask in their own chat or in a conversation of the whole Project.",
};

interface Request { db: Queryable; run: RunRecord; spaceId: string; projectId: string; userId: string; docs: WorkDocRow[]; sets: WorkDocSet[]; readers: string[]; settings: NonNullable<Awaited<ReturnType<typeof loadWorkDocSettings>>> }

/** Opens one request in the module's lock order, or refuses it. */
async function openRequest(db: Queryable, run: RunRecord): Promise<Request> {
  const { space_id: spaceId, project_id: projectId, instructed_by_user_id: userId } = run;
  if (!projectId || !userId || (!run.session_id && !isDispatchedTaskRun(run)) || (run.capability_id && WORK_DOCS_CAPABILITIES.has(run.capability_id))) throw new Refused("not_project_conversation", "Work documents are written from a Project conversation or Task.");
  const trigger = await effectiveRunTrigger(db, run);
  if (!ATTENDED_TRIGGER_ORIGINS.has(trigger.origin) || trigger.instructedByUserId !== userId) throw new Refused("unattended_origin", "Only a turn the person set going themself may write a named document.");
  const authority = await lockWorkDocsAuthority(db, spaceId, projectId, userId);
  if (authority !== "ok") throw new Refused(authority, authority === "not_writer" ? "The person cannot write this Project; an owner can give them write access." : "The Project is archived or gone.");
  await lockProjectMailConsents(db, spaceId, projectId);
  const settings = await loadWorkDocSettings(db, spaceId, projectId, { lock: "update" });
  if (!settings?.enabled) throw new Refused("disabled", "Work documents are turned off for this Project; they can be turned on in its settings.");
  const ranBy = await runReaders(db, { id: run.id, space_id: spaceId, visibility: run.visibility ?? "private", owner_user_id: run.owner_user_id ?? null, session_id: run.session_id ?? null });
  const conversation = run.session_id ? await projectConversation(db, spaceId, projectId, run.session_id) : null;
  if (run.session_id && !conversation?.readers.includes(userId)) throw new Refused("conversation_unavailable", "The conversation is no longer available.");
  const readers = conversation ? outputReaders(conversation.readers, ranBy) : ranBy;
  if (!readers.length || readers.includes(UNKNOWN_AUDIENCE)) throw new Refused("audience_unknown", "Who reads this conversation could not be determined.");
  return { db, run, spaceId, projectId, userId, settings, readers, ...await inSight(db, spaceId, projectId, readers) };
}

/** The documents and directories a request finds by name now: only those everyone who sees the answer reads, for a refusal names candidates. */
async function inSight(db: Queryable, spaceId: string, projectId: string, readers: readonly string[]): Promise<Pick<Request, "docs" | "sets">> {
  const all = await listAgentWorkDocuments(db, spaceId, projectId);
  const readable = await documentsReadableByAll(db, spaceId, all.map(doc => doc.note_id), readers, { agent: true });
  const docs = all.filter(doc => readable.has(doc.note_id));
  return { docs, sets: (await loadSets(db, (await loadWorkDocSettings(db, spaceId, projectId))!)).filter(set => set.id === null || docs.some(doc => doc.collection_id === set.id && doc.slot_code === "00")) };
}

/** What this text brings of the person's own, or a refusal when it may rest on what is not theirs to give here. */
async function bringing(request: Request, text: string): Promise<HeldSource[]> {
  const { db, run, spaceId, projectId, userId } = request, sessionId = run.session_id ?? null;
  const admission = await turnAdmission(db, { spaceId, projectId, sessionId, runId: run.id, until: await turnMoment(db, spaceId, run.id) });
  const verdict = await admission.verdict(text);
  // Their own ordinary notes and chat they may put there themself, by asking for it; a mailbox has its own permission.
  // Whatever else keeps these words back refuses them, by what was found of the words themselves: also text the
  // conversation only had from a document it was since taken out of, or somebody else's held document they name.
  const blocked = verdict.blocked.filter(item => !(item.source.kind === "private" && item.source.owner_user_id === userId));
  if (blocked.length) { const reason = foremost(blocked); throw new Refused(reason, RECOVERY[reason]); }
  if (sessionId) {
    const conversation = await projectConversation(db, spaceId, projectId, sessionId);
    if (!await ownDirectConversation(db, spaceId, projectId, conversation, userId) && await audienceForReaders(db, spaceId, projectId, conversation?.readers ?? []) !== "project") throw new Refused("conversation_audience", RECOVERY.conversation_audience);
  }
  return verdict.admitted ? verdict.sources : [];
}

const setOf = (request: Request, name: string | undefined): WorkDocSet | undefined => {
  if (name === undefined) return undefined;
  const found = resolveDirectory(request.sets, name);
  if ("problem" in found) throw new Refused("directory_not_found", "There is no directory of that name.", { directories: request.sets.flatMap(set => set.name ?? []) });
  return found.set;
};

function find(request: Request, name: string, directory: WorkDocSet | undefined): WorkDocRow {
  const found = resolveDocument(request.docs, name, directory?.id);
  if ("doc" in found) return found.doc;
  throw new Refused(found.problem, NOT_FOUND[found.problem](name), { asked_for: name, candidates: candidatesOf(found.candidates) });
}
const NOT_FOUND: Record<DocumentProblem, (name: string) => string> = {
  document_ambiguous: name => `“${name}” fits several documents; ask the person which, or use the id.`,
  document_not_found: name => `No work document is “${name}” here.`,
  document_elsewhere: name => `“${name}” lies in another directory than the one named. Name its own directory, or none; for a new document give the new title alone.`,
  document_superseded: name => `“${name}” is an earlier version that gave its place to another document, and only its id reaches it. Name the present one; it may be in the trash when none is given here. Use the earlier one's id only when the person means that very one.`,
};

const REFUSALS: Record<string, string> = {
  document_deprecated: "That document is already deprecated.", document_required: "The Project always keeps that document; its content can be changed, not the document itself.",
  different_directory: "Both documents have to be in the same directory.", unchanged: "It is called that already.", title_taken: "Another document already has that name; name that one, or choose another name.",
  invalid_title: "That name does not work for this document.", passage_not_found: "None of those sections is in the document.", nothing_left: "That would leave nothing behind; rename the document instead.",
};
function done<T extends object>(result: Restructured<T>): T & { ok: true } {
  if (!result.ok) throw new Refused(result.reason, REFUSALS[result.reason] ?? "The change was not possible.");
  return result as T & { ok: true };
}

/** Sections the system keeps from the documents themselves: writing there would be overwritten. */
const KEPT_SECTIONS: ReadonlySet<string> = new Set([INDEX_SECTION, GROUP_MAP_SECTION, GUIDE_SECTION, OVERVIEW_SECTION, GOAL_SECTION, DIRECTORIES_SECTION, "阅读协议"]);

const splitSections = (blocks: readonly Block[]): Array<{ section: string; blocks: Block[] }> => {
  const out: Array<{ section: string; blocks: Block[] }> = [{ section: "", blocks: [] }];
  for (const block of blocks) {
    const level = headingLevel(block);
    if (level !== null && level <= 2) out.push({ section: pmBlockText(block).trim(), blocks: [block] });
    else out.at(-1)!.blocks.push(block);
  }
  return out;
};

/** The whole document as the person asked for it: the new text instead of its own, beside what the system keeps up in it. */
function replacedBody(held: LockedDocument, body: readonly Block[]): Block[] {
  const own = new Set(ownSections(held).flatMap(item => item.blocks));
  const given = new Set(splitSections(body).map(item => item.section));
  const was = splitSections(held.content);
  const front: Block[] = [], back: Block[] = [];
  for (const { section, blocks } of was) {
    if (!FRAME_SECTIONS.has(section) || (given.has(section) && !KEPT_SECTIONS.has(section))) continue;
    (section === POSITIONING || section === USAGE ? front : back).push(...blocks.filter(block => !own.has(block)));
  }
  return [...front, ...splitSections(body).filter(item => !KEPT_SECTIONS.has(item.section)).flatMap(item => item.blocks), ...back];
}

function replacedSection(held: LockedDocument, section: string, body: readonly Block[]): Block[] {
  const range = sectionRange(held.content, section);
  if (range) return [...held.content.slice(0, range.start), ...body, ...held.content.slice(range.end)];
  // A lead's synthesis stands before the overview the system keeps under it.
  const kept = held.content.findIndex(block => headingLevel(block) !== null && KEPT_SECTIONS.has(pmBlockText(block).trim())), at = section === SUMMARY_SECTION && kept >= 0 ? kept : held.content.length;
  return [...held.content.slice(0, at), pm.heading(2, section), ...body, ...held.content.slice(at)];
}

interface Written {
  changed: string[]; answer: Record<string, unknown>;
  /** The documents what was written is said to rest on, beside those it was moved out of. */
  basis?: string[];
}

async function writeDocument(scope: NoteWriteScope, request: Request, ctx: ChangeContext, input: Extract<WorkDocsEditInput, { operation: "write" }>, sources: readonly HeldSource[]): Promise<Written> {
  const directory = setOf(request, input.directory);
  if (!input.document && !input.new_title) throw new Refused("target_required", "Name the document, or the title of a new one.");
  const day = /^\s*(\d{6})\s*-/u.exec(input.new_title ?? "")?.[1];
  if (day && !isCalendarDate(day)) throw new Refused("invalid_title", `${day} is not a date; a dated document is named by its day, as YYMMDD.`);
  if (input.section && KEPT_SECTIONS.has(input.section)) throw new Refused("section_kept_by_system", "That section is kept up from the documents themselves; write the document it lists instead.");
  const named = (input.based_on ?? []).map(name => find(request, name, directory));
  let doc: WorkDocRow | undefined, created = false;
  if (input.document) {
    const found = resolveDocument(request.docs, input.document, directory?.id);
    if ("doc" in found) doc = found.doc;
    else if (found.problem !== "document_not_found" || !input.new_title) doc = find(request, input.document, directory);
  }
  if (!doc) {
    const set = directory ?? request.sets[0]!, placer = await WorkDocsPlacer.open(scope, set, ctx.runId);
    // A new document, and a group begun for it, are held from the start for whoever it rests on.
    placer.rests = mergeSources([...sources, ...[...(await unreleasedSources(scope.db, request.spaceId, named.map(item => item.note_id))).values()].flat()]);
    const place = await placer.place({ noteId: null, title: input.new_title!, byPerson: true, group: input.group_number ?? null, stage: null, positioning: input.positioning ?? null, usage: input.usage ?? null, section: null }, []);
    doc = placer.active(place.noteId)!;
    // A name that is there already is that document: said, never written over as if it were new.
    if (!placer.created) throw new Refused("title_taken", "A document of that name is there already; name it as the document to write to it.", { candidates: [{ document_id: doc.note_id, title: doc.title, version: doc.version }] });
    created = true;
  }
  if (doc.status !== "active") throw new Refused("document_deprecated", "That document is deprecated and kept only as a trace.");
  await new PgKnowledgeRepository(scope.db).requireNoteWriteReach({ spaceId: request.spaceId, userId: request.userId }, doc.note_id);
  const held = await lockDocument(scope.db, request.spaceId, doc.note_id);
  if (!created && input.mode !== "append" && input.expected_version === undefined) throw new Refused("version_required", "Read the document first and give the version you read: replacing needs it.", { document_id: doc.note_id, version: held.version });
  if (!created && input.expected_version !== undefined && input.expected_version !== held.version) throw new Refused("changed_since_read", "Somebody changed the document since it was read. Read it again, keep what they wrote, then write.", { document_id: doc.note_id, version: held.version });
  const basis = named.filter(item => item.note_id !== doc!.note_id);
  let blocks = await workDocBlocks(scope.db, request.spaceId, request.projectId, input.text);
  // The title is the document's own; repeated at the head of the text it is not a passage.
  if (headingLevel(blocks[0] ?? {}) === 1) blocks = blocks.slice(1);
  if (!blocks.length) throw new Refused("nothing_to_write", "The text holds nothing to write.");
  const source: Block = { type: "paragraph", content: [{ type: "text", text: `来源：按要求整理 · ${new Date().toISOString().slice(0, 10)}` }, ...basis.flatMap(item => [{ type: "text", text: " · " }, pm.link(item.title, noteHref(request.spaceId, item.note_id))])] };
  const lead = slotKind(doc.slot_code) === "group_lead", whole = blocks.every(block => (headingLevel(block) ?? 9) > 2);
  // A whole lead given without sections of its own is its synthesis.
  const section = input.section ?? (input.mode === "append" ? DEFAULT_SECTION : input.mode === "replace" && lead && whole ? SUMMARY_SECTION : null);
  const mode = input.mode === "replace" && section ? "replace_section" : input.mode;
  if (mode === "replace_section" && !section) throw new Refused("section_required", "Name the section to replace.");
  const body = [...blocks, source];
  const range = section ? sectionRange(held.content, section) : null;
  const content = mode === "append" ? (range ? [...held.content.slice(0, range.end), ...body, ...held.content.slice(range.end)] : [...held.content, pm.heading(2, section!), ...body])
    : mode === "replace_section" ? replacedSection(held, section!, body) : replacedBody(held, body);
  const written = await writeContent(scope, ctx, doc.note_id, held, content, { asked: input.mode, section });
  // What is gone is no longer the organiser's; a synthesis the person had written is kept as theirs.
  const present = new Set(written.content.map(blockIdOf));
  const gone = Object.keys(held.records).filter(key => !key.startsWith("nav:") && !present.has(key));
  if (mode !== "append" && (section === SUMMARY_SECTION || mode === "replace")) gone.push("nav:summary");
  if (gone.length) await scope.db.query(`UPDATE project_work_doc_documents SET system_blocks_json=system_blocks_json - $3::text[], updated_at=now() WHERE space_id=$1 AND note_id=$2`, [request.spaceId, doc.note_id, gone]);
  // Which turn each passage came from, and from which documents: what is marked confidential later is found by it
  // (`confidential.ts`). It names no record, so for every other purpose the passage is the person's own.
  const before = new Set(held.content.map(blockIdOf)), said = new Set(body.map(block => pmBlockText(block)));
  await mergeSystemBlocks(scope.db, request.spaceId, doc.note_id, Object.fromEntries(written.content.flatMap(block => {
    const id = blockIdOf(block);
    return id && !before.has(id) && said.has(pmBlockText(block)) ? [[id, { hash: blockHash(block), entry_ids: [], run_id: ctx.runId!, based_on: basis.map(item => item.note_id) }]] : [];
  })));
  await recordChange(scope.db, ctx, "write", doc.note_id, { mode: input.mode, section, created, from_version: held.version, version: written.version, based_on: basis.map(item => item.note_id) });
  return { changed: [doc.note_id], basis: basis.map(item => item.note_id), answer: { document_id: doc.note_id, title: doc.title, version: written.version, created, ...(section ? { section } : {}), chars: input.text.length } };
}

/** The words of a request that end up in the documents. */
const wordsOf = (input: WorkDocsEditInput): string => (input.operation === "write" ? [input.text, input.new_title, input.positioning, input.usage, input.section] : input.operation === "open_directory" ? [input.name, input.goal, input.acceptance]
  : "new_title" in input ? [input.new_title] : []).filter(Boolean).join("\n");

export async function editWorkDocs(db: Queryable, run: RunRecord, rawInput: unknown, idempotencyKey: string | null): Promise<Outcome> {
  const input = WorkDocsEditInputSchema.parse(rawInput);
  const requestKey = requestKeyOf([run.id, idempotencyKey ?? input]);
  return answering(db, async tx => {
    const request = await openRequest(tx, run);
    const { spaceId, projectId, userId } = request;
    const before = (await tx.query<{ result: Record<string, unknown> }>(`SELECT detail_json->'answer' AS result FROM project_work_doc_changes WHERE space_id=$1 AND project_id=$2 AND request_key=$3`, [spaceId, projectId, requestKey])).rows[0];
    if (before) return { ok: true, already_done: true, ...before.result };
    const words = wordsOf(input), sources = words ? await bringing(request, words) : [];
    const ctx: ChangeContext = { spaceId, projectId, runId: run.id, userId, source: "ai_adhoc", reason: input.reason ?? null };
    const reach = new PgKnowledgeRepository(tx);
    const mine = async (doc: WorkDocRow) => { await reach.requireNoteWriteReach({ spaceId, userId }, doc.note_id); return doc; };
    const { changed, answer } = await withNoteWrites(tx, async (scope): Promise<Written> => {
      // Whatever is written, the documents have their `00` and the other required ones first, as an organisation gives them.
      await ensureStructure(scope, request.settings);
      Object.assign(request, await inSight(tx, spaceId, projectId, request.readers));
      let result: Written, involved: string[] = [];
      if (input.operation === "write") { result = await writeDocument(scope, request, ctx, input, sources); involved = [...result.changed, ...result.basis!]; }
      else if (input.operation === "open_directory") {
        const documents = [];
        for (const name of input.documents ?? []) documents.push({ doc: await mine(find(request, name, request.sets[0])), overview: null });
        involved = documents.map(item => item.doc.note_id);
        const main = request.sets.find(set => set.id === null)!;
        const set = await openDirectory(scope, ctx, main, { name: input.name, goal: input.goal, acceptance: input.acceptance, documents });
        if (!set) throw new Refused("directory_not_opened", "That name is taken, or one of the documents is a required one, a group lead or empty and stays in the main directory, or they come from more than eight groups: move those of eight groups at most.");
        request.sets.push(set);
        const docs = await listWorkDocuments(tx, spaceId, projectId, set.id);
        result = { changed: [...involved, ...docs.map(doc => doc.note_id)], answer: { directory: set.name, document_id: docs.find(doc => doc.slot_code === "00")?.note_id ?? null, moved: documents.map(item => item.doc.title) } };
      } else {
        const directory = setOf(request, input.directory);
        const doc = await mine(find(request, input.operation === "merge" ? input.into : input.document, directory));
        const set = request.sets.find(item => item.id === doc.collection_id)!;
        involved = [doc.note_id];
        if (input.operation === "rename") result = { changed: [doc.note_id], answer: { document_id: doc.note_id, was: doc.title, title: done(await renameDocument(scope, ctx, set, doc, input.new_title, true)).title } };
        else if (input.operation === "deprecate") result = { changed: [], answer: { document_id: doc.note_id, was: doc.title, title: done(await deprecateDocument(scope, ctx, set, doc)).title } };
        else if (input.operation === "split") {
          const wanted = new Set(input.sections.map(name => name.trim())), held = await lockDocument(tx, spaceId, doc.note_id);
          const ids = ownSections(held).filter(item => wanted.has(item.section)).flatMap(item => item.blocks.map(blockIdOf)).filter((id): id is string => id !== null);
          const made = done(await splitDocument(scope, ctx, set, doc, ids, input.new_title, true));
          result = { changed: [doc.note_id, made.note_id], answer: { document_id: made.note_id, split_from: doc.title } };
        } else {
          const from: WorkDocRow[] = [];
          for (const name of input.documents) { const item = await mine(find(request, name, directory)); if (!from.includes(item)) from.push(item); }
          involved.push(...from.map(item => item.note_id));
          for (const item of from) done(await mergeDocuments(scope, ctx, set, item, doc));
          result = { changed: involved, answer: { document_id: doc.note_id, title: doc.title, merged: from.map(item => item.title) } };
        }
      }
      // What the changed documents rest on now: what the words bring, and whatever moved out of a held one.
      const moved = [...(await unreleasedSources(tx, spaceId, involved)).values()].flat();
      const rests = mergeSources([...sources, ...moved]);
      if (rests.some(source => source.owner_user_id !== heldBy(rests))) throw new Refused("private_source", RECOVERY.private_source);
      if (result.changed.length) await holdDocuments(tx, { spaceId, projectId, noteIds: result.changed, sources: rests });
      // Directories before the main set, whose 00 names them.
      for (const set of (await loadSets(tx, (await loadWorkDocSettings(tx, spaceId, projectId))!)).reverse()) await syncNavigation(scope, set, { runId: run.id, ensureLeads: true });
      return result;
    });
    const now = (await listWorkDocuments(tx, spaceId, projectId, "all")).find(doc => doc.note_id === answer.document_id);
    const told = { operation: input.operation, ...answer, ...(now ? { title: now.title, version: now.version, link: noteHref(spaceId, now.note_id) } : {}), ...(sources.length ? { only_the_person_reads_it: "It rests on their own mail or private content, so nobody who joins the Project later reads it until they allow it." } : {}) };
    await recordChange(tx, { ...ctx, requestKey }, "write", (answer.document_id as string | null) ?? null, { request: input.operation, changed, answer: told });
    return { ok: true, ...told };
  });
}

/** A transaction that ends in an answer: what refuses it writes nothing and says why. */
async function answering(db: Queryable, act: (tx: Queryable) => Promise<Outcome>): Promise<Outcome> {
  try { return await withQueryableTransaction(db, act); }
  catch (error) {
    if (error instanceof Refused) return { ok: false, reason: error.reason, message: error.message, ...error.detail };
    if (error instanceof HttpError && [403, 404, 409, 422].includes(error.statusCode)) return { ok: false, reason: error.statusCode === 403 || error.statusCode === 404 ? "not_allowed" : "not_possible", message: error.message };
    throw error;
  }
}

/** The person answered about an unsettled record: it goes where they said, in their words if they corrected it, or is dropped. */
export async function settleWorkDocEntry(db: Queryable, run: RunRecord, rawInput: unknown, _idempotencyKey: string | null): Promise<Outcome> {
  const input = WorkDocsSettleInputSchema.parse(rawInput);
  return answering(db, async tx => {
    const request = await openRequest(tx, run);
    const { spaceId, projectId, userId } = request;
    const entry = (await tx.query<WorkDocEntryRow>(`SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e WHERE e.space_id=$1 AND e.project_id=$2 AND e.id=$3 AND e.audience='project'`, [spaceId, projectId, input.entry_id])).rows[0];
    if (!entry) throw new Refused("entry_not_found", "No such record; use the entry_id exactly as it was given.");
    if (entry.status === "applied") return { ok: true, already_done: true, document_id: entry.applied_note_id };
    if (entry.status === "discarded") return { ok: true, already_done: true, dropped: true };
    if (entry.status !== "unplaced" && entry.status !== "needs_review") throw new Refused("entry_not_open", "That record is being organised by itself; nothing has to be settled.");
    const sources = input.text ? await bringing(request, [input.text, input.new_title].filter(Boolean).join("\n")) : [];
    const directory = setOf(request, input.directory);
    const doc = input.document ? find(request, input.document, directory) : null;
    const target = doc ? { note_id: doc.note_id, ...(input.section ? { section: input.section } : {}) } : input.new_title ? { new_document_title: input.new_title, ...(input.group_number ? { group_number: input.group_number } : {}) } : undefined;
    const result = await resolveEntry(tx, { project_id: projectId, entry_id: entry.id, decision: input.decision === "place" ? "apply" : "discard", ...(input.text ? { text: input.text } : {}), ...(target ? { target } : {}) }, { space_id: spaceId }, userId,
      { runId: run.id, collectionId: directory?.id, sources });
    if (input.decision === "discard") return { ok: true, dropped: result.status === "discarded", settled: result.settled_entry_ids.length };
    if (result.status !== "applied") throw new Refused("entry_withdrawn", "What that record rested on is no longer available to the Project, so it was not written.");
    const now = (await listWorkDocuments(tx, spaceId, projectId, "all")).find(item => item.note_id === result.note_id);
    return { ok: true, document_id: result.note_id, title: now?.title ?? null, version: result.note_version, settled: result.settled_entry_ids.length };
  });
}
