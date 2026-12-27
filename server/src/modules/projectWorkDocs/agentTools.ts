import { WORK_DOC_KEY_KINDS, WorkDocsCaptureInputSchema, WorkDocsReadInputSchema, type SystemActionId, type WorkDocEntryKind, type WorkDocRestriction } from "@rainver/protocol";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import type { SystemActionExecutor } from "../systemActions/gateway.js";
import { canReadProject, projectReaderIds } from "../projects/access.js";
import { UNKNOWN_AUDIENCE } from "../plugins/dataAccess.js";
import { CONTINUATION_SECTION, READING_PROTOCOL } from "./method/betterNotesMethod.js";
import { loadWorkDocSettings, readWorkDocSettings } from "./settings.js";
import { audienceForReaders, capturedTurnReaders, isDispatchedTaskRun, outputReaders, ownDirectConversation, projectConversation, runReaders, type ConversationRunFacts } from "./audience.js";
import { entriesWithRevokedSource, entryWords } from "./jobAuthority.js";
import { MAIL_NOT_SHARED, turnAdmission, turnMoment, type EntryVerdict } from "./admission.js";
import { recordDelivery } from "./documentSources.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { candidatesOf, resolveDocument, resolveDirectory } from "./documentRefs.js";
import { loadSets } from "./sets.js";
import { confidentialWorkDocs } from "./confidential.js";
import { editWorkDocs, settleWorkDocEntry } from "./agentEdits.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";
import { ATTENDED_TRIGGER_ORIGINS } from "../policy/decisionCore.js";
import { ContentAccessAuditService } from "../contentAccess/audit.js";
import { ENTRY_COLUMNS, insertEntries, KIND_LABELS, type WorkDocEntryRow } from "./entries.js";
import { admitConsolidation, PENDING_TRIGGER_COUNT, WORK_DOCS_CAPABILITIES } from "./consolidation.js";
import { atPlace } from "./places.js";
import { outdatedContinuation, outdatedNote, progressLine, workProgress } from "./liveProgress.js";
import { documentsReadableByAll, documentText, listAgentWorkDocuments, type WorkDocRow } from "./documents.js";

/** Entries one Run may capture: a conversation turn records its few substantive changes, not a log. */
export const MAX_ENTRIES_PER_RUN = 18;
export const READ_CHARS = 6_000;
/** What one read returns of the documents the person named, all together: enough to work from, the rest by offset. */
export const NAMED_READ_CHARS = 24_000;
/** What these documents do not hold, and the action that does: read with them when resuming. */
export const LIVE_STATE = Object.freeze({ tasks: "task.list" });
const KEY_KINDS: ReadonlySet<WorkDocEntryKind> = new Set(WORK_DOC_KEY_KINDS);

type Refusal = { recorded: 0; reason: string };

function refuse(tool: string, reason: string, message: string) {
  return { modelResult: { ok: true, tool, recorded: 0, reason, message }, summary: { tool_name: tool, ok: true, recorded: 0, reason } };
}

/**
 * Records the substantive changes of the current turn as pending work-document
 * entries. Only a turn a person set going (`effectiveRunTrigger` at an attended
 * root — a delegated child answers as its root) records: an unattended origin
 * (scheduled, autonomous, an unverifiable chain) records nothing, as other
 * Project-internal records are origin-gated. Entries carry the real time of the
 * turn's message; a turn from before the Project's history boundary records
 * nothing (earlier conversations are a backfill, never captured silently).
 *
 * The audience is decided by who reads the conversation and what it holds,
 * never by the Agent nor by the Run's visibility label (a Project direct turn's
 * Run is `space_shared`, its conversation is one person's): the conversation
 * must be a live one of this Project that the instructing person reads, and
 * the readers are those of both the conversation and the Run's own read gate,
 * or the conversation's alone when the Run held only its own Room turn
 * (`capturedTurnReaders`). An entry is `project` only when every Project reader is
 * among them and what the turn holds of anybody's own allows what it says
 * (`admission.ts`, asked of each entry by itself); otherwise it is `private` to
 * the instructing person, with the reason. One entry that stays private keeps
 * none of the others back. A key change, or enough waiting Project
 * entries, starts one background organisation as a child of this turn.
 *
 * A dispatched Task's Run has no conversation: it records under the same
 * origin gate, for its Run's readers.
 */
/** What the person is told of an entry that stayed theirs, and what would change it. Said only where nobody else reads the answer. */
const RESTRICTION_NOTES: Record<WorkDocRestriction, string> = {
  mail_not_shared: MAIL_NOT_SHARED,
  private_source: "It rests on somebody's private content.",
  confidential: "It was marked confidential; the mark can be lifted.",
  source_unresolved: "Where part of it came from could not be determined.",
  conversation_audience: "Not everyone in the Project reads this conversation; it can be shared from the work documents page.",
};

function runFacts(run: RunRecord, sessionId: string | null): ConversationRunFacts {
  return { id: run.id, space_id: run.space_id, visibility: run.visibility ?? "private", owner_user_id: run.owner_user_id ?? null, session_id: sessionId };
}

export async function captureWorkDocEntries(db: Queryable, run: RunRecord, rawInput: unknown, messageId: string | null): Promise<{ recorded: number; duplicates: number; audience: string; restriction: string | null; organisation: string; kept_private?: string } | Refusal> {
  const input = WorkDocsCaptureInputSchema.parse(rawInput);
  const taskRun = isDispatchedTaskRun(run);
  if (!run.project_id || (!run.session_id && !taskRun)) return { recorded: 0, reason: "not_project_conversation" };
  if (run.capability_id && WORK_DOCS_CAPABILITIES.has(run.capability_id)) return { recorded: 0, reason: "work_docs_run" };
  const userId = run.instructed_by_user_id;
  if (!userId) return { recorded: 0, reason: "no_instructing_person" };
  const projectId = run.project_id, sessionId = run.session_id ?? null;
  return withQueryableTransaction(db, async tx => {
    const trigger = await effectiveRunTrigger(tx, run);
    if (!ATTENDED_TRIGGER_ORIGINS.has(trigger.origin) || !trigger.instructedByUserId) return { recorded: 0, reason: "unattended_origin" };
    // The module's lock order: the Project, its mailbox consents, then its setting row.
    const project = (await tx.query<{ status: string }>(`SELECT status FROM projects WHERE space_id=$1 AND id=$2 AND deleted_at IS NULL FOR SHARE`, [run.space_id, projectId])).rows[0];
    if (!project) return { recorded: 0, reason: "project_not_found" };
    if (project.status !== "active") return { recorded: 0, reason: "project_inactive" };
    // What a mailbox's owner allows stays as it is judged until this is recorded.
    await lockProjectMailConsents(tx, run.space_id, projectId);
    const settings = await loadWorkDocSettings(tx, run.space_id, projectId, { lock: "update" });
    if (!settings) return { recorded: 0, reason: "project_not_found" };
    if (!settings.enabled) return { recorded: 0, reason: "disabled" };
    if (!await canReadProject(tx, run.space_id, projectId, userId)) return { recorded: 0, reason: "not_project_reader" };
    const occurredAt = (await tx.query<{ at: string }>(
      `SELECT to_char(COALESCE(
                (SELECT created_at FROM messages WHERE space_id=$1 AND id=$2 AND session_id=$3),
                (SELECT created_at FROM runs WHERE space_id=$1 AND id=$4)) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
      [run.space_id, messageId, sessionId, run.id],
    )).rows[0]?.at;
    if (!occurredAt) return { recorded: 0, reason: "no_turn_time" };
    if (Date.parse(occurredAt) < Date.parse(settings.history_boundary_at)) return { recorded: 0, reason: "before_history_boundary" };
    const already = Number((await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM project_work_doc_entries WHERE space_id=$1 AND captured_by_run_id=$2`, [run.space_id, run.id],
    )).rows[0]!.n);
    const room = Math.max(0, MAX_ENTRIES_PER_RUN - already);
    if (!room) return { recorded: 0, reason: "run_limit" };
    let readers: string[], heardBy: readonly string[];
    if (sessionId) {
      const conversation = await projectConversation(tx, run.space_id, projectId, sessionId);
      if (!conversation) return { recorded: 0, reason: "conversation_unavailable" };
      if (!conversation.readers.includes(userId)) return { recorded: 0, reason: "not_conversation_reader" };
      heardBy = conversation.readers;
      // Run-only content stays with the Run's readers; a turn holding only its own Room turn (and the documents its readers read) is the conversation's.
      ({ readers } = await capturedTurnReaders(tx, conversation, runFacts(run, sessionId)));
    } else heardBy = readers = await runReaders(tx, runFacts(run, null));
    const wide = await audienceForReaders(tx, run.space_id, projectId, readers) === "project";
    const admission = await turnAdmission(tx, { spaceId: run.space_id, projectId, sessionId, runId: run.id, until: await turnMoment(tx, run.space_id, run.id) });
    const taken = input.entries.slice(0, room).map(entry => ({ kind: entry.kind, summary: entry.summary, detail: entry.detail ?? null, topic: entry.topic ?? null }));
    const verdicts: EntryVerdict[] = [];
    for (const entry of taken) {
      const verdict = await admission.verdict(entryWords(entry));
      verdicts.push(wide || verdict.restriction ? verdict : { admitted: false, restriction: "conversation_audience", sources: verdict.sources });
    }
    const { inserted, duplicates } = await insertEntries(tx, run.space_id, projectId, taken.map((entry, i) => ({
      ...entry, sourceKind: "conversation" as const, sourceSessionId: sessionId, sourceRunId: run.id, sourceMessageId: messageId,
      sourceOccurredAt: occurredAt, audience: verdicts[i]!.admitted ? "project" as const : "private" as const, ownerUserId: userId, capturedByRunId: run.id,
      capturedByAgentId: "agent_id" in run ? run.agent_id : null, restriction: verdicts[i]!.restriction, heldSources: verdicts[i]!.sources,
    })));
    const admitted = verdicts.filter(verdict => verdict.admitted).length, kept = [...new Set(verdicts.flatMap(verdict => verdict.restriction ? [verdict.restriction] : []))];
    const audience = admitted === verdicts.length ? "project" : admitted ? "mixed" : "private";
    let organisation = "none";
    if (admitted && inserted.length) {
      const key = taken.some((entry, i) => verdicts[i]!.admitted && KEY_KINDS.has(entry.kind));
      const pending = Number((await tx.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM project_work_doc_entries WHERE space_id=$1 AND project_id=$2 AND audience='project' AND status='pending'`,
        [run.space_id, projectId],
      )).rows[0]!.n);
      if (key || pending >= PENDING_TRIGGER_COUNT) {
        // A child of this turn: it spends and writes only as this turn's root could. A reader who
        // cannot write the Project still records; organisation waits for a writer's turn or request.
        organisation = (await admitConsolidation(tx, { spaceId: run.space_id, projectId, requesterUserId: trigger.instructedByUserId!, trigger: { kind: "key_change", runId: run.id } })).outcome;
      }
    }
    // The person is told where only they hear it; in a shared conversation the others are not told of it (their own page shows it).
    const said = kept.filter(reason => reason !== "conversation_audience");
    const alone = heardBy.length === 1 && heardBy[0] === userId;
    return { recorded: inserted.length, duplicates, audience, restriction: kept[0] ?? null, organisation,
      ...(said.length ? { kept_private: alone ? `${verdicts.length - admitted} of these stayed private to the person. Say so once, in one short sentence. ${said.map(reason => RESTRICTION_NOTES[reason]).join(" ")}`
        : `${verdicts.length - admitted} of these stayed private to the person who asked. Others read this conversation: do not mention it here.` } : {}) };
  });
}

/**
 * Reads the Project's work documents back for the current conversation or dispatched Task: the
 * reading protocol and index first, then 00 or one named document, bounded.
 * What it returns is seen by everyone who reads this Run's output or the
 * conversation it answers in (`outputReaders`, each side by its real reader
 * set, so a Space member outside the Project neither blocks nor is audited).
 * Only documents all of them read in full (and that carry no Source lineage)
 * are listed or returned; open Project items only when all of them read the
 * Project, each item's source rechecked now; the person's own private items
 * only in their own direct chat on a Run nobody else reads.
 */
export async function readWorkDocs(db: Queryable, run: RunRecord, rawInput: unknown): Promise<Record<string, unknown>> {
  const input = WorkDocsReadInputSchema.parse(rawInput);
  if (!run.project_id || (!run.session_id && !isDispatchedTaskRun(run))) return { available: false, reason: "not_project_conversation" };
  const userId = run.instructed_by_user_id;
  if (!userId) return { available: false, reason: "no_instructing_person" };
  const projectId = run.project_id;
  if (!await canReadProject(db, run.space_id, projectId, userId)) return { available: false, reason: "not_project_reader" };
  const settings = await readWorkDocSettings(db, run.space_id, projectId);
  if (!settings) return { available: false, reason: "project_not_found" };
  const conversation = run.session_id ? await projectConversation(db, run.space_id, projectId, run.session_id) : null;
  if (run.session_id && !conversation?.readers.includes(userId)) return { available: false, reason: "conversation_unavailable" };
  const ranBy = await runReaders(db, runFacts(run, run.session_id ?? null));
  // A dispatched Task answers in no conversation: only its Run's readers see this.
  const readers = conversation ? outputReaders(conversation.readers, ranBy) : ranBy;
  if (!readers.length || readers.includes(UNKNOWN_AUDIENCE)) return { available: false, reason: "audience_unknown" };
  const docs = await listAgentWorkDocuments(db, run.space_id, projectId);
  const readable = await documentsReadableByAll(db, run.space_id, docs.map(doc => doc.note_id), readers, { agent: true });
  const visible = docs.filter(doc => readable.has(doc.note_id));
  // A directory is named to whoever reads its own 00.
  const sets = (await loadSets(db, settings)).filter(set => set.id === null || visible.some(doc => doc.collection_id === set.id && doc.slot_code === "00"));
  const names = new Map(sets.map(set => [set.id, set.name]));
  const index = visible.map(doc => ({ document_id: doc.note_id, title: doc.title, slot: doc.slot_code, group: doc.group_number, status: doc.status, version: doc.version, ...(doc.superseded ? { earlier_version: true } : {}), ...(doc.collection_id ? { directory: names.get(doc.collection_id) ?? null } : {}) }));
  const directory = input.directory === undefined ? undefined : resolveDirectory(sets, input.directory);
  if (directory && "problem" in directory) return { available: true, enabled: settings.enabled, reading_protocol: READING_PROTOCOL, live_state: LIVE_STATE, index, document: null, reason: "directory_not_found", directories: sets.flatMap(set => set.name ?? []) };
  const targets: WorkDocRow[] = [], notFound: unknown[] = [];
  if (input.documents) {
    for (const name of input.documents) {
      const found = resolveDocument(visible, name, directory?.set.id);
      if ("doc" in found) { if (!targets.includes(found.doc)) targets.push(found.doc); } else notFound.push({ asked_for: name, reason: found.problem, candidates: candidatesOf(found.candidates) });
    }
  } else {
    const one = input.document_id ? visible.find(doc => doc.note_id === input.document_id && (!directory || doc.collection_id === directory.set.id)) : atPlace(visible.filter(doc => doc.collection_id === (directory?.set.id ?? null)), "00");
    if (one) targets.push(one);
  }
  if ((input.document_id || input.documents) && !targets.length) return { available: true, enabled: settings.enabled, reading_protocol: READING_PROTOCOL, live_state: LIVE_STATE, index, document: null, reason: "document_not_readable", ...(notFound.length ? { not_found: notFound } : {}) };
  const target = targets[0];
  // B11: a document read into the conversation is a detail read by each of its readers (cross-person rows only).
  if (targets.length) {
    const audit = new ContentAccessAuditService(db), noteIds = targets.map(doc => doc.note_id);
    for (const reader of readers) {
      await audit.recordReads({ spaceId: run.space_id, resourceType: "space_object", resourceIds: noteIds, viewerUserId: reader, accessType: "agent_read",
        agentId: "agent_id" in run ? run.agent_id ?? null : null, runId: run.id, actionId: "project.work_docs.read" });
    }
  }
  // What this turn says later may rest on what it is given now (`admission.ts`).
  await recordDelivery(db, { spaceId: run.space_id, runId: run.id, noteIds: targets.map(doc => doc.note_id) });
  let left = input.documents ? NAMED_READ_CHARS : READ_CHARS;
  const read = targets.map((doc, i) => {
    const text = documentText(doc.content_json), offset = Math.min(i ? 0 : input.offset ?? 0, text.length);
    // What a short document leaves goes to the later ones.
    const slice = text.slice(offset, offset + Math.floor(left / (targets.length - i)));
    left -= slice.length;
    return { document_id: doc.note_id, title: doc.title, version: doc.version, offset, text: slice, next_offset: offset + slice.length < text.length ? offset + slice.length : null };
  });
  const projectReaders = new Set(await projectReaderIds(db, run.space_id, projectId));
  const sharedOpen = readers.every(id => projectReaders.has(id));
  // Private items only where nobody else sees the answer: the person's own direct chat, on a Run only they read.
  // How far work is belongs to whoever reads the Project; a reader outside it is told nothing of it.
  const progress = sharedOpen ? progressLine((await workProgress(db, { spaceId: run.space_id, projectId, readers })).progress) : null;
  const outdated = sharedOpen && target?.slot_code === "00" && target.status === "active" && !target.superseded && target.collection_id === null ? await outdatedContinuation(db, { spaceId: run.space_id, projectId, readers, top: target }) : [];
  const own = ranBy.length === 1 && ranBy[0] === userId && await ownDirectConversation(db, run.space_id, projectId, conversation, userId);
  const rows = sharedOpen || own ? (await db.query<WorkDocEntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM project_work_doc_entries e
      WHERE space_id=$1 AND project_id=$2 AND status IN ('pending','claimed','unplaced','needs_review')
        AND (($3 AND audience='project') OR ($4 AND audience='private' AND owner_user_id=$5))
      ORDER BY created_at DESC LIMIT 20`,
    [run.space_id, projectId, sharedOpen, own, userId],
  )).rows : [];
  // The stored audience may be stale: a Project item whose source no longer admits the Project is not read out.
  const revoked = await entriesWithRevokedSource(db, run.space_id, projectId, rows.filter(row => row.audience === "project"));
  const given = rows.filter(row => !revoked.has(row.id));
  await recordDelivery(db, { spaceId: run.space_id, runId: run.id, noteIds: [], entryIds: given.map(row => row.id) });
  const open = given.map(row => ({ entry_id: row.id, label: KIND_LABELS[row.kind], summary: row.summary, audience: row.audience, status: row.status, ...(row.restriction && own ? { why_private: RESTRICTION_NOTES[row.restriction] } : {}) }));
  return {
    available: true, enabled: settings.enabled, reading_protocol: READING_PROTOCOL,
    live_state: { ...LIVE_STATE, ...(progress ? { under_way_now: progress } : {}), ...(outdated.length ? { check_first: outdated.map(item => ({ passage: item.text, because: outdatedNote(item) })) } : {}) },
    continuation_section: CONTINUATION_SECTION, index,
    document: input.documents ? null : read[0] ?? null, ...(input.documents ? { documents: read, ...(notFound.length ? { not_found: notFound } : {}) } : {}),
    not_yet_organised: open,
  };
}

export function registerProjectWorkDocsSystemActionExecutors(
  executors: Map<SystemActionId, SystemActionExecutor>,
  config: ServerConfig,
  run: RunRecord,
  context: { messageId: string | null } = { messageId: null },
): void {
  if (!config.databaseUrl || !run.project_id) return;
  const db = getDbPool(config.databaseUrl);
  executors.set("project.work_docs.capture" as SystemActionId, async input => {
    const result = await captureWorkDocEntries(db, run, input, context.messageId);
    if ("reason" in result) return refuse("project.work_docs.capture", result.reason, "Nothing was recorded.");
    return {
      modelResult: { ok: true, tool: "project.work_docs.capture", ...result },
      summary: { tool_name: "project.work_docs.capture", ok: true, recorded: result.recorded, duplicates: result.duplicates, audience: result.audience, organisation: result.organisation },
    };
  });
  executors.set("project.work_docs.read" as SystemActionId, async input => {
    const result = await readWorkDocs(db, run, input);
    const document = (result.document ?? (result.documents as unknown[] | undefined)?.[0]) as { document_id?: string; next_offset?: number | null } | null | undefined;
    return {
      modelResult: { ok: true, tool: "project.work_docs.read", ...result },
      summary: { tool_name: "project.work_docs.read", ok: true, available: result.available, document_id: document?.document_id ?? null, truncated: document?.next_offset != null },
    };
  });
  const write = (id: SystemActionId, act: (input: unknown, key: string | null) => Promise<Record<string, unknown>>) => executors.set(id, async (input, call) => {
    const result = await act(input, call?.idempotency_key ?? null);
    return { modelResult: { tool: id, ...result }, summary: { tool_name: id, ok: result.ok === true, ...(result.reason ? { reason: result.reason } : {}), ...(result.document_id ? { document_id: result.document_id } : {}) } };
  });
  write("project.work_docs.edit" as SystemActionId, (input, key) => editWorkDocs(db, run, input, key));
  write("project.work_docs.settle" as SystemActionId, (input, key) => settleWorkDocEntry(db, run, input, key));
  write("project.work_docs.confidential" as SystemActionId, input => confidentialWorkDocs(db, run, input, context.messageId));
}
