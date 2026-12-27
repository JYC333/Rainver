import type { WorkDocRestriction } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { projectReaderIds } from "../projects/access.js";
import { conversationSourceFacts, readRunContextTaint, runSensitiveReads, sensitiveConversationReads, sourceOwnersOf, type SensitiveConversationRead } from "../runs/contextTaint.js";
import { GMAIL_CONSENT_ID, GMAIL_DIGEST_CONSENT_ID } from "../plugins/coreDataToolDescriptors.js";
import { mailboxesOfConsents, mailboxesOwned, mailboxesSharingResults } from "../sources/gmail/gmailProjectResults.js";
import { REQUIRED_DOCUMENTS } from "./method/betterNotesMethod.js";
import { apartFromMail, saidIn, sentencesOf, takesUp } from "./saidFrom.js";

/**
 * What a turn's own sources allow of what it says.
 *
 * A turn holds more than its message: private mail, somebody's notes, a passage
 * they called confidential, its conversation's earlier reads. Which of that it
 * held is what the server recorded when each was delivered (`contextTaint.ts`),
 * inherited from turn to turn — never what a model says it used, and never only
 * the present turn. Each source is weighed by itself, against whose it is and
 * who reads the Project:
 *
 * - its owner allowed the Project what is organised from it → the Project's;
 * - its owner is the only reader of the Project → the Project's too, in
 *   documents that stay theirs until they allow more (`documentSources.ts`);
 * - anything else, unknown owners and incomplete records included → protected.
 *
 * What a turn says beside a protected source is not lost with it: a sentence
 * that stands in words which cannot have come from that source — written before
 * anything of the kind reached the conversation, or typed by the very person it
 * belongs to — is the conversation's own (`saidIn`). Only what cannot be told
 * apart stays with its owner, with the reason.
 *
 * A mark reaches exactly what it is on: a passage, a message or a conversation
 * wherever its words were copied, a mail in every conversation of the Project
 * that read it, and a document's text taken back for it wherever that was
 * given. Beside it, what anybody types afterwards is theirs unless it visibly
 * takes the marked words up (`saidFrom.ts`); an answer given afterwards cannot
 * be told apart.
 */

export interface HeldSource {
  /** `mail`, a person's other `private` content, a passage called `confidential`, or one whose origin is not known. */
  kind: "mail" | "private" | "confidential" | "unresolved";
  owner_user_id: string | null;
  connection_id?: string | null;
  grant_id?: string | null;
  mark_id?: string;
}

export interface EntryVerdict { admitted: boolean; restriction: WorkDocRestriction | null; sources: HeldSource[] }
export interface Blocked { source: HeldSource; reason: WorkDocRestriction }
/** A verdict on one text, with exactly what keeps this text back; `restriction` is the foremost of its reasons. */
export interface TextVerdict extends EntryVerdict { blocked: Blocked[] }

export interface TurnAdmission {
  /** Sources of the one person who reads the Project: a document written from them is theirs until they release it. */
  own: HeldSource[];
  blocked: Blocked[];
  /** Whether this text may be the Project's, and what of the turn's own sources it may rest on. */
  verdict(text: string): Promise<TextVerdict>;
  /**
   * The marks this text rests on, each weighed by itself and nothing else asked: neither who reads the conversation nor
   * what else it held. Only these keep it back as confidential, and lifting them gives it back. `known`: words the text
   * may have taken from elsewhere than what is marked here, as good as said beside it.
   */
  marksIn(text: string, known?: readonly string[]): Promise<HeldSource[]>;
  /** Whether the conversation was given a document's text that was since taken back as confidential. */
  withdrawn: boolean;
  /** The conversation's messages that rest on none of its protected sources; null while it holds none. */
  independentMessages(): Promise<string[] | null>;
}

export interface TurnRef {
  spaceId: string; projectId: string; sessionId: string | null; runId: string | null;
  /** The conversation as it was then; null as it is now. A later read never reaches back to an earlier turn. */
  until: string | null;
}

/** The end of one turn, at full precision: its Run's beginning, or its own message where that was stored a moment later. */
export async function turnMoment(db: Queryable, spaceId: string, runId: string): Promise<string | null> {
  return (await db.query<{ at: string }>(
    `SELECT to_char(GREATEST(r.created_at, m.created_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM runs r
       LEFT JOIN messages m ON m.id=r.model_override_json #>> '{chat_turn,user_message_id}' AND m.space_id=r.space_id AND m.session_id=r.session_id WHERE r.space_id=$1 AND r.id=$2`, [spaceId, runId],
  )).rows[0]?.at ?? null;
}

interface MarkRow {
  id: string; owner_user_id: string; kind: "conversation" | "message" | "excerpt" | "mail"; session_id: string; message_id: string | null; mail_message_id: string | null;
  /** The marked words; null for a mail, whose text is not kept here. */
  text: string | null;
  /** When this conversation came to hold it; null when that is not known. */
  at: string | null;
}
/** Text taken back from a document for a mark, in a conversation that had been given it before. */
interface Withdrawn { mark_id: string; owner_user_id: string; text: string }

const EVIDENCE_MESSAGES = 300;
const CONVERSATION_HOPS = 50;
/** The text a withdrawal took out of a document, from the document's own history: no second copy of it is kept. `c` is the change. */
const WITHDRAWN_TEXT_SQL = `SELECT string_agg(jsonb_path_query_array(b.value, 'strict $.**.text')::text, E'\n') AS text
          FROM note_revisions v CROSS JOIN LATERAL jsonb_array_elements(v.content_json->'content') AS b(value)
         WHERE v.space_id=c.space_id AND v.note_id=c.note_id AND v.version=(c.detail_json->>'version')::int AND c.detail_json->'blocks' ? (b.value->'attrs'->>'blockId')`;

/** This turn's conversation and every one whose words were copied into it. */
async function reachedConversations(db: Queryable, turn: TurnRef): Promise<string[]> {
  if (!turn.sessionId) return [];
  return (await db.query<{ id: string }>(
    `WITH RECURSIVE reach(session_id, depth) AS (
       SELECT $2::varchar, 0
       UNION
       SELECT (m.metadata_json->'reference'->>'source_id')::varchar, reach.depth + 1 FROM reach JOIN messages m ON m.space_id=$1 AND m.session_id=reach.session_id
        WHERE m.role='system' AND m.metadata_json->'reference'->>'kind' IN ('thread','messages') AND reach.depth < ${CONVERSATION_HOPS} AND ($3::timestamptz IS NULL OR reach.depth>0 OR m.created_at<=$3))
     SELECT DISTINCT session_id AS id FROM reach WHERE session_id IS NOT NULL`, [turn.spaceId, turn.sessionId, turn.until],
  )).rows.map(row => row.id);
}

/** What the held documents and records given to these conversations' turns, or to this one, rest on (`documentSources.ts`). */
async function deliveredSources(db: Queryable, turn: TurnRef, sessions: readonly string[]): Promise<HeldSource[]> {
  return (await db.query<HeldSource>(
    `WITH given AS (SELECT DISTINCT d.resource_type, d.resource_id FROM project_work_doc_deliveries d JOIN runs r ON r.id=d.run_id AND r.space_id=d.space_id
        WHERE d.space_id=$1 AND (r.id=$2 OR (r.session_id=ANY($3::varchar[]) AND ($5::timestamptz IS NULL OR r.session_id<>$4 OR r.created_at<=$5))))
     SELECT DISTINCT s.kind, s.owner_user_id, s.connection_id, s.grant_id FROM given JOIN project_work_doc_sources s ON given.resource_type='note' AND s.note_id=given.resource_id AND s.space_id=$1 AND s.released_at IS NULL
     UNION SELECT source->>'kind', source->>'owner_user_id', source->>'connection_id', source->>'grant_id'
       FROM given JOIN project_work_doc_entries e ON given.resource_type='entry' AND e.id=given.resource_id AND e.space_id=$1, jsonb_array_elements(e.held_sources_json) source`,
    [turn.spaceId, turn.runId, [...sessions], turn.sessionId, turn.until],
  )).rows;
}

/** The held documents of the Project, by what their titles say: a name is known without the document having been read. */
async function heldTitles(db: Queryable, turn: TurnRef): Promise<Array<{ says: string; source: HeldSource }>> {
  const rows = (await db.query<HeldSource & { title: string }>(
    `SELECT DISTINCT so.title, s.kind, s.owner_user_id, s.connection_id, s.grant_id FROM project_work_doc_sources s JOIN space_objects so ON so.id=s.note_id AND so.space_id=s.space_id
      WHERE s.space_id=$1 AND s.project_id=$2 AND s.released_at IS NULL`, [turn.spaceId, turn.projectId])).rows;
  return rows.flatMap(({ title, ...source }) => {
    // What every Project's documents are called says nothing of this one.
    if (REQUIRED_TITLES.has(title)) return [];
    const says = title.split(/[：:]/u).at(-1)!.trim(); return says.length >= 4 ? [{ says, source }] : [];
  });
}
const REQUIRED_TITLES: ReadonlySet<string> = new Set(REQUIRED_DOCUMENTS.map(doc => doc.title));

const AT = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
/** As much of a marked conversation as is compared with. */
const CONVERSATION_CHARS = 60_000;

/**
 * The live marks that reach this turn: on its conversation, on one whose words were copied into it, or on a mail that
 * any of these read. The mail is known by its owner and id, so it is the same one wherever it was marked. A mark counts
 * from when its words came here.
 */
async function confidentialMarks(db: Queryable, turn: TurnRef, sessions: readonly string[]): Promise<MarkRow[]> {
  if (!sessions.length && !turn.runId) return [];
  return (await db.query<MarkRow>(
    `WITH copied AS (SELECT min(created_at) AS at FROM messages WHERE space_id=$1 AND session_id=$2 AND role='system' AND metadata_json->'reference'->>'kind' IN ('thread','messages')),
     mail_reads AS (SELECT l.owner_user_id, mail.id AS mail_id, bool_or(r.session_id=$2) AS here, min(r.created_at) FILTER (WHERE r.session_id=$2) AS at
        FROM runs r JOIN agent_data_read_logs l ON l.run_id=r.id AND l.space_id=r.space_id AND l.resource_type='gmail_message' CROSS JOIN LATERAL jsonb_array_elements_text(l.resource_ids_json) AS mail(id)
       WHERE r.space_id=$1 AND (r.id=$6 OR (r.session_id=ANY($4::varchar[]) AND ($3::timestamptz IS NULL OR r.session_id<>$2 OR r.created_at<=$3)))
         AND EXISTS (SELECT 1 FROM project_confidential_marks k WHERE k.space_id=$1 AND k.project_id=$5 AND k.kind='mail' AND k.lifted_at IS NULL AND k.owner_user_id=l.owner_user_id AND k.mail_message_id=mail.id)
       GROUP BY l.owner_user_id, mail.id)
     SELECT k.id, k.owner_user_id, k.kind, k.session_id, k.message_id, k.mail_message_id,
            CASE k.kind WHEN 'mail' THEN NULL WHEN 'conversation' THEN CASE WHEN k.session_id=$2 THEN NULL ELSE
              (SELECT right(string_agg(c.content, E'\n' ORDER BY c.created_at, c.id), ${CONVERSATION_CHARS}) FROM messages c WHERE c.space_id=$1 AND c.session_id=k.session_id AND c.role IN ('user','assistant')) END
              ELSE COALESCE(k.excerpt, m.content) END AS text,
            ${AT("CASE WHEN k.kind='mail' THEN CASE WHEN mail_reads.here THEN mail_reads.at ELSE copied.at END WHEN k.session_id=$2 THEN m.created_at ELSE copied.at END")} AS at
       FROM project_confidential_marks k CROSS JOIN copied
       LEFT JOIN messages m ON m.id=k.message_id AND m.space_id=k.space_id
       LEFT JOIN mail_reads ON k.kind='mail' AND k.project_id=$5 AND mail_reads.owner_user_id=k.owner_user_id AND mail_reads.mail_id=k.mail_message_id
      WHERE k.space_id=$1 AND k.lifted_at IS NULL
        AND CASE WHEN k.kind='mail' THEN mail_reads.mail_id IS NOT NULL
                 ELSE k.session_id=ANY($4::varchar[]) AND (k.kind='conversation' OR $3::timestamptz IS NULL OR k.session_id<>$2 OR m.created_at IS NULL OR m.created_at<=$3) END`,
    [turn.spaceId, turn.sessionId, turn.until, [...sessions], turn.projectId, turn.runId],
  )).rows;
}

/** What these conversations' turns were given of documents before it was taken back for a mark that still stands (`withdrawal.ts`). */
async function withdrawnTexts(db: Queryable, turn: TurnRef, sessions: readonly string[]): Promise<Withdrawn[]> {
  return (await db.query<Withdrawn>(
    `SELECT DISTINCT k.id AS mark_id, k.owner_user_id, taken.text
       FROM project_work_doc_changes c
       JOIN project_work_doc_deliveries d ON d.space_id=c.space_id AND d.resource_type='note' AND d.resource_id=c.note_id AND d.delivered_at<=c.created_at
       JOIN runs r ON r.id=d.run_id AND r.space_id=d.space_id AND (r.id=$3 OR (r.session_id=ANY($4::varchar[]) AND ($6::timestamptz IS NULL OR r.session_id<>$5 OR r.created_at<=$6)))
       JOIN project_confidential_marks k ON k.space_id=c.space_id AND k.lifted_at IS NULL AND c.detail_json->'marks' ? k.id
       CROSS JOIN LATERAL (${WITHDRAWN_TEXT_SQL}) taken
      WHERE c.space_id=$1 AND c.project_id=$2 AND c.action='withdraw' AND taken.text IS NOT NULL`,
    [turn.spaceId, turn.projectId, turn.runId, [...sessions], turn.sessionId, turn.until],
  )).rows;
}

async function memoryOwners(db: Queryable, spaceId: string, grantIds: readonly string[]): Promise<HeldSource[]> {
  if (!grantIds.length) return [];
  const rows = (await db.query<{ id: string; owner: string }>(`SELECT id, granting_user_id AS owner FROM personal_memory_grants WHERE id=ANY($1::varchar[])`, [[...grantIds]])).rows;
  return grantIds.map(id => ({ kind: "private", owner_user_id: rows.find(row => row.id === id)?.owner ?? null }));
}

/** Everything the turn held that is somebody's own, by what the server recorded. */
async function heldSources(db: Queryable, turn: TurnRef): Promise<{ sources: HeldSource[]; marks: MarkRow[]; withdrawn: Withdrawn[] }> {
  const { spaceId, sessionId, runId } = turn;
  const reads: SensitiveConversationRead[] = [], sources: HeldSource[] = [];
  const unresolved = () => { sources.push({ kind: "unresolved", owner_user_id: null }); };
  const addPersonal = (items: ReadonlyArray<{ owner_user_id?: string | null }>) => { for (const item of items) sources.push({ kind: "private", owner_user_id: item.owner_user_id ?? null }); };
  if (sessionId) {
    const held = await sensitiveConversationReads(db, spaceId, sessionId, { until: turn.until });
    const facts = await conversationSourceFacts(db, spaceId, sessionId, { until: turn.until });
    if (!held.complete || !facts.complete) unresolved();
    reads.push(...held.reads);
    for (const owner of facts.ordinaryOwnerUserIds) sources.push({ kind: "private", owner_user_id: owner });
    sources.push(...await memoryOwners(db, spaceId, facts.personalMemoryGrantIds));
    addPersonal(facts.personalReads);
    // A bounded task's transcript froze Source material into its prompt under a gate of its own: whose it is, is not known here.
    if ((await db.query(`SELECT 1 FROM runs WHERE space_id=$1 AND session_id=$2 AND execution_kind='provider_task' AND ($3::timestamptz IS NULL OR created_at<=$3) LIMIT 1`, [spaceId, sessionId, turn.until])).rows.length) unresolved();
  }
  if (runId) {
    const taint = await readRunContextTaint(db, spaceId, runId);
    const held = await runSensitiveReads(db, spaceId, runId);
    if (!held.complete || (!taint && !sessionId)) unresolved();
    reads.push(...held.reads);
    if (taint) {
      // A direct conversation's own readers read the instructing person's content already; a Task's Run has none to say so.
      for (const owner of sessionId ? taint.ordinary_source_owner_user_ids ?? taint.ordinary_owner_user_ids : sourceOwnersOf(taint, null)) sources.push({ kind: "private", owner_user_id: owner });
      const known = new Set([...reads.map(read => read.ownerUserId), ...sources.map(source => source.owner_user_id)]);
      for (const owner of taint.non_instructing_owner_user_ids) if (!known.has(owner)) sources.push({ kind: "private", owner_user_id: owner });
      sources.push(...await memoryOwners(db, spaceId, taint.personal_memory_grant_ids));
      addPersonal((taint.plugin_reads ?? []).filter(read => read.data_class !== "sensitive"));
    }
  }
  const mailboxes = await mailboxesOfConsents(db, spaceId, reads.flatMap(read => read.gmailScope ? [read.gmailScope.grant_id] : []));
  for (const read of reads) {
    if ((read.pluginId !== GMAIL_CONSENT_ID && read.pluginId !== GMAIL_DIGEST_CONSENT_ID) || read.ownerUserId === null) { sources.push({ kind: read.ownerUserId === null ? "unresolved" : "private", owner_user_id: read.ownerUserId }); continue; }
    const grant = read.gmailScope?.grant_id ?? null;
    sources.push({ kind: "mail", owner_user_id: read.ownerUserId, connection_id: grant ? mailboxes.get(grant) ?? null : null, grant_id: grant });
  }
  const sessions = await reachedConversations(db, turn);
  sources.push(...await deliveredSources(db, turn, sessions));
  const marks = await confidentialMarks(db, turn, sessions);
  for (const mark of marks) sources.push({ kind: "confidential", owner_user_id: mark.owner_user_id, mark_id: mark.id });
  return { marks, withdrawn: await withdrawnTexts(db, turn, sessions), sources: distinct(sources) };
}

/** Each source once. */
function distinct(sources: readonly HeldSource[]): HeldSource[] {
  const seen = new Set<string>();
  return sources.filter(source => { const key = JSON.stringify([source.kind, source.owner_user_id, source.connection_id ?? null, source.mark_id ?? null]); return !seen.has(key) && Boolean(seen.add(key)); });
}

interface EvidenceRow { id: string; role: string; user_id: string | null; content: string; at: string }

/** What was answered here from a marked mail. */
async function mailReplies(db: Queryable, turn: TurnRef, mark: MarkRow): Promise<string[]> {
  return (await db.query<{ content: string }>(
    `SELECT m.content FROM messages m WHERE m.space_id=$1 AND m.role='assistant' AND m.run_id IN (
       SELECT l.run_id FROM agent_data_read_logs l JOIN runs r ON r.id=l.run_id AND r.space_id=l.space_id
        WHERE l.space_id=$1 AND r.project_id=$2 AND l.owner_user_id=$3 AND l.resource_type='gmail_message' AND l.resource_ids_json ? $4)
      ORDER BY m.created_at DESC LIMIT 50`, [turn.spaceId, turn.projectId, mark.owner_user_id, mark.mail_message_id],
  )).rows.map(row => row.content);
}

/**
 * Texts of the conversation that cannot have come from the protected sources, sentence by sentence where one is
 * marked: what was written before the first of the others was there, or typed by their one owner; and beside a mark,
 * what was there before it, or what a person typed since that takes nothing of it up. `whole`: all of the message.
 */
async function independentTexts(db: Queryable, turn: TurnRef, protectedSources: readonly HeldSource[], marks: readonly MarkRow[], limit: number | null = EVIDENCE_MESSAGES): Promise<Array<{ id: string; text: string; whole: boolean }>> {
  if (!turn.sessionId || marks.some(mark => mark.kind === "conversation" && mark.session_id === turn.sessionId)) return [];
  const others = protectedSources.filter(source => source.kind !== "confidential"), owners = new Set(others.map(source => source.owner_user_id));
  const owner = owners.size === 1 ? [...owners][0]! : null;
  const since = others.length ? (await db.query<{ at: string | null }>(
    `SELECT ${AT("min(x.at)")} AS at FROM (
       SELECT created_at AS at FROM runs WHERE space_id=$1 AND session_id=$2 AND ((context_taint_json IS NOT NULL AND (has_context_taint IS NOT FALSE OR jsonb_typeof(context_taint_json)<>'object')) OR execution_kind='provider_task')
       UNION ALL SELECT r.created_at FROM project_work_doc_deliveries d JOIN runs r ON r.id=d.run_id AND r.space_id=d.space_id WHERE d.space_id=$1 AND r.session_id=$2
          AND (EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE d.resource_type='note' AND s.note_id=d.resource_id AND s.space_id=$1)
            OR EXISTS (SELECT 1 FROM project_work_doc_entries e WHERE d.resource_type='entry' AND e.id=d.resource_id AND e.space_id=$1 AND jsonb_array_length(e.held_sources_json)>0))
       UNION ALL SELECT created_at FROM messages WHERE space_id=$1 AND session_id=$2 AND (metadata_json->>'room_display'='reference' OR metadata_json->>'shared_from'='private_gmail_summary')) x`,
    [turn.spaceId, turn.sessionId],
  )).rows[0]?.at ?? null : null;
  const rows = (await db.query<EvidenceRow>(
    `SELECT id, role, user_id, content, ${AT("created_at")} AS at FROM messages
      WHERE space_id=$1 AND session_id=$2 AND role IN ('user','assistant') AND ($5::timestamptz IS NULL OR created_at<=$5)
        AND metadata_json->>'shared_from' IS NULL
        AND (NOT $6 OR ($3::timestamptz IS NOT NULL AND created_at<$3) OR (role='user' AND $4::varchar IS NOT NULL AND user_id=$4))
      ORDER BY created_at DESC, id DESC ${limit === null ? "" : `LIMIT ${limit}`}`,
    [turn.spaceId, turn.sessionId, since, owner, turn.until, others.length > 0],
  )).rows;
  if (!marks.length) return rows.map(row => ({ id: row.id, text: row.content, whole: true }));
  const mails = new Map<string, { before: string[]; replies: string[] }>();
  for (const mark of marks) if (mark.kind === "mail") mails.set(mark.id, { before: rows.filter(row => mark.at !== null && row.at < mark.at).map(row => row.content), replies: await mailReplies(db, turn, mark) });
  return rows.flatMap(row => {
    const on = marks.filter(mark => mark.message_id === row.id);
    if (on.some(mark => mark.kind === "message")) return [];
    // Around a marked passage the pieces stand apart, so nothing is read across it.
    const pieces = on.reduce((parts, mark) => parts.flatMap(part => part.split(mark.text!)), [row.content]).flatMap(sentencesOf);
    const free = pieces.filter(piece => marks.every(mark => {
      if (mark.at !== null && row.at < mark.at) return true;
      if (row.role !== "user" && !on.includes(mark)) return false;
      return mark.kind === "mail" ? apartFromMail(piece, mails.get(mark.id)!) : mark.text !== null && !takesUp(piece, mark.text);
    }));
    return free.map(text => ({ id: row.id, text, whole: !on.length && free.length === pieces.length }));
  });
}

/** Whether the owner alone reads the Project now, or allowed it what is organised from this source. */
async function weigh(db: Queryable, turn: TurnRef, source: HeldSource, readers: readonly string[], sharing: (owner: string) => Promise<Set<string>>): Promise<"shared" | "own" | WorkDocRestriction> {
  if (source.kind === "confidential") return "confidential";
  if (source.owner_user_id === null || source.kind === "unresolved") return "source_unresolved";
  if (source.kind === "mail") {
    const shared = await sharing(source.owner_user_id);
    // A read that did not record its mailbox could be of any of them: then every one has to be allowed.
    const of = source.connection_id ? [source.connection_id] : shared.size ? await mailboxesOwned(db, turn.spaceId, source.owner_user_id) : [];
    if (of.length && of.every(id => shared.has(id))) return "shared";
  }
  if (readers.length === 1 && readers[0] === source.owner_user_id) return "own";
  return source.kind === "mail" ? "mail_not_shared" : "private_source";
}

export async function turnAdmission(db: Queryable, turn: TurnRef): Promise<TurnAdmission> {
  const { sources, marks, withdrawn } = await heldSources(db, turn);
  const readers = sources.length ? await projectReaderIds(db, turn.spaceId, turn.projectId) : [];
  const shared = new Map<string, Set<string>>();
  const sharing = async (owner: string) => {
    if (!shared.has(owner)) shared.set(owner, await mailboxesSharingResults(db, { spaceId: turn.spaceId, projectId: turn.projectId, ownerUserId: owner }));
    return shared.get(owner)!;
  };
  const own: HeldSource[] = [], blocked: TurnAdmission["blocked"] = [];
  for (const source of sources) {
    const verdict = await weigh(db, turn, source, readers, sharing);
    if (verdict === "own") own.push(source);
    else if (verdict !== "shared") blocked.push({ source, reason: verdict });
  }
  const held = [...own, ...blocked.map(item => item.source)];
  const evidence = new Map<string, string[]>();
  /** Whether this text is said by what the conversation held apart from these sources, and takes up nothing marked. */
  const apartFrom = async (text: string, beside: "all" | "blocked"): Promise<boolean> => {
    if (marks.some(mark => mark.text !== null && takesUp(text, mark.text))) return false;
    if (!evidence.has(beside)) evidence.set(beside, (await independentTexts(db, turn, beside === "all" ? held : blocked.map(item => item.source), marks)).map(item => item.text));
    return saidIn(text, evidence.get(beside)!);
  };
  let titles: Awaited<ReturnType<typeof heldTitles>> | null = null;
  const besideMark = new Map<string, string[]>();
  const repeatsWithdrawn = (text: string) => withdrawn.filter(item => takesUp(text, item.text));
  const marksIn = async (text: string, known: readonly string[] = []): Promise<HeldSource[]> => {
    const found = new Map<string, HeldSource>();
    const add = (id: string, owner: string) => { found.set(id, { kind: "confidential", owner_user_id: owner, mark_id: id }); };
    for (const item of repeatsWithdrawn(text)) add(item.mark_id, item.owner_user_id);
    for (const mark of marks) {
      if (found.has(mark.id)) continue;
      // Typed beside a passage called confidential, words that take it up are said from it, whoever typed them.
      if (mark.text !== null && takesUp(text, mark.text)) { add(mark.id, mark.owner_user_id); continue; }
      if (!besideMark.has(mark.id)) besideMark.set(mark.id, (await independentTexts(db, turn, [], [mark])).map(item => item.text));
      if (!saidIn(text, [...besideMark.get(mark.id)!, ...known])) add(mark.id, mark.owner_user_id);
    }
    return [...found.values()];
  };
  const refused = (on: Blocked[], sources: HeldSource[]): TextVerdict => ({ admitted: false, restriction: foremost(on), blocked: on, sources: distinct([...sources, ...on.map(item => item.source)]) });
  return {
    own, blocked, withdrawn: withdrawn.length > 0, marksIn,
    async verdict(text) {
      // What keeps this very text back: of the marks around it only those it rests on, so the reason told is the one that holds.
      const restsOn = async (): Promise<Blocked[]> => [...(await marksIn(text)).map((source): Blocked => ({ source, reason: "confidential" })), ...blocked.filter(item => item.reason !== "confidential")];
      // Refused though no single mark accounts for it: it cannot be told apart from them together.
      const blocking = async (): Promise<Blocked[]> => { const of = await restsOn(); return of.length ? of : blocked; };
      if (repeatsWithdrawn(text).length) return refused(await blocking(), own);
      titles ??= await heldTitles(db, turn);
      const named = titles.filter(item => text.includes(item.says)).map(item => item.source);
      if (named.length) {
        const reads = await projectReaderIds(db, turn.spaceId, turn.projectId), theirs: Blocked[] = [];
        for (const source of named) {
          const verdict = await weigh(db, turn, source, reads, sharing);
          if (verdict !== "own" && verdict !== "shared") theirs.push({ source, reason: verdict });
        }
        // Whose name it says is reason enough: a mark or a read this text has nothing of is not told as one.
        if (theirs.length) return refused([...theirs, ...(blocked.length ? await restsOn() : [])], [...own, ...named]);
      }
      // A held document of the one reader's own that it names is no reason against it; what it says is held with that document.
      const admitted = (sources: readonly HeldSource[]): TextVerdict => ({ admitted: true, restriction: null, blocked: [], sources: distinct([...sources, ...named]) });
      if (!named.length && (!held.length || await apartFrom(text, "all"))) return admitted([]);
      // Told apart from what keeps it back, it may still rest on the reader's own, and is held with that.
      if (!blocked.length || await apartFrom(text, "blocked")) return admitted(own);
      return refused(await blocking(), [...own, ...named]);
    },
    async independentMessages() {
      if (!held.length && !withdrawn.length) return null;
      return [...new Set((await independentTexts(db, turn, held, marks, null)).filter(item => item.whole && !repeatsWithdrawn(item.text).length).map(item => item.id))];
    },
  };
}

/** Whose mailbox it is, the reader of this may not know: it says who can allow it and how, and claims it to be nobody's. */
export const MAIL_NOT_SHARED = "It rests on mail whose owner has not allowed this Project to keep what is organised from it, or has ended that. Only that mailbox's owner can allow it, once for this Project: if they are the person here and want it, call source.gmail.setup.propose with share_results true and they confirm the card in this conversation; otherwise they do it in their own conversation or under Connectors → Gmail. What was kept is then recorded by itself.";

/** The one reason told: what a person asked for first, then what they can change, then what nobody can settle. */
const ORDER: readonly WorkDocRestriction[] = ["confidential", "mail_not_shared", "private_source", "source_unresolved", "conversation_audience"];
export const foremost = (blocked: readonly Blocked[]): WorkDocRestriction => ORDER.find(reason => blocked.some(item => item.reason === reason))!;

/** Whether everything protected here is this person's own: they may confirm its words for the Project themselves. */
export function ownToGive(admission: Pick<TurnAdmission, "blocked">, userId: string): boolean {
  return admission.blocked.every(item => item.source.kind !== "unresolved" && item.source.owner_user_id === userId);
}

/** Verdicts of many entries, asking each turn once; a conversation holding nothing of anybody's answers for all its turns. */
export class Admissions {
  private readonly turns = new Map<string, Promise<TurnAdmission>>();
  private readonly clear = new Map<string, Promise<boolean>>();
  constructor(private readonly db: Queryable, private readonly spaceId: string, private readonly projectId: string) {}

  async of(turn: Pick<TurnRef, "sessionId" | "runId" | "until">): Promise<TurnAdmission> {
    const { sessionId } = turn;
    if (sessionId) {
      if (!this.clear.has(sessionId)) this.clear.set(sessionId, turnAdmission(this.db, { spaceId: this.spaceId, projectId: this.projectId, sessionId, runId: null, until: null }).then(all => !all.own.length && !all.blocked.length && !all.withdrawn));
      if (await this.clear.get(sessionId)) turn = { sessionId, runId: turn.runId, until: null };
    }
    const key = JSON.stringify([sessionId, turn.runId, turn.until]);
    if (!this.turns.has(key)) this.turns.set(key, turnAdmission(this.db, { spaceId: this.spaceId, projectId: this.projectId, ...turn }));
    return this.turns.get(key)!;
  }
}
