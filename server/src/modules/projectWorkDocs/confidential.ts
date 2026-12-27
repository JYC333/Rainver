import { randomUUID } from "node:crypto";
import { WorkDocsConfidentialInputSchema, type WorkDocConfidentialMarkDto } from "@rainver/protocol";
import { withQueryableTransaction, type Queryable } from "../routeUtils/common.js";
import type { RunRecord } from "../runs/repository.js";
import { ATTENDED_TRIGGER_ORIGINS } from "../policy/decisionCore.js";
import { canReadProject } from "../projects/access.js";
import { effectiveRunTrigger } from "../systemActions/effectiveRunTrigger.js";
import { projectConversation } from "./audience.js";
import { lockProjectMailConsents } from "../sources/gmail/gmailProjectResults.js";
import { loadWorkDocSettings } from "./settings.js";
import { requestUpkeep } from "./upkeepRequests.js";
import { takeBack } from "./withdrawal.js";

/**
 * What a person says is confidential: exactly the passage, message, mail or
 * conversation they named, and what is said from it (`admission.ts`), stays
 * out of what the Project records until they lift it. What is unrelated goes
 * on being recorded. A mark is its maker's; nobody else lifts it or is told of
 * it. Marking takes back what was already recorded from it, wherever it went
 * (`withdrawal.ts`). A document's history keeps its earlier text, which is said.
 */
type Outcome = Record<string, unknown> & { ok: boolean };
const refuse = (reason: string, message: string): Outcome => ({ ok: false, reason, message });

const PREVIEW_CHARS = 60;
const previewOf = (value: string | null) => { const line = value?.replace(/\s+/gu, " ").trim() ?? ""; return line ? ([...line].length > PREVIEW_CHARS ? `${[...line].slice(0, PREVIEW_CHARS).join("")}…` : line) : null; };

interface MarkRow { id: string; kind: WorkDocConfidentialMarkDto["kind"]; session_id: string; title: string | null; excerpt: string | null; content: string | null; created_at: string }

/** The person's own live marks in a Project, or in one conversation of it. */
export async function confidentialMarksOf(db: Queryable, spaceId: string, projectId: string, userId: string, sessionId: string | null = null): Promise<WorkDocConfidentialMarkDto[]> {
  return (await db.query<MarkRow>(
    `SELECT k.id, k.kind, k.session_id, s.title, k.excerpt, m.content, to_char(k.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at
       FROM project_confidential_marks k JOIN sessions s ON s.id=k.session_id AND s.space_id=k.space_id AND s.deleted_at IS NULL
       LEFT JOIN messages m ON m.id=k.message_id AND m.space_id=k.space_id
      WHERE k.space_id=$1 AND k.project_id=$2 AND k.owner_user_id=$3 AND k.lifted_at IS NULL AND ($4::varchar IS NULL OR k.session_id=$4)
      ORDER BY k.created_at DESC, k.id LIMIT 100`, [spaceId, projectId, userId, sessionId],
  )).rows.map(row => ({ id: row.id, kind: row.kind, session_id: row.session_id, conversation_title: row.title, preview: previewOf(row.excerpt ?? row.content), created_at: row.created_at }));
}

/** Lifts one of the person's own marks; what it kept back is looked at again. False: it is not theirs, or not there. */
export async function liftConfidentialMark(db: Queryable, spaceId: string, projectId: string, userId: string, markId: string): Promise<boolean> {
  const lifted = (await db.query(`UPDATE project_confidential_marks SET lifted_at=now() WHERE space_id=$1 AND project_id=$2 AND owner_user_id=$3 AND id=$4 AND lifted_at IS NULL`, [spaceId, projectId, userId, markId])).rowCount ?? 0;
  if (lifted) await requestUpkeep(db, spaceId, projectId);
  return lifted > 0;
}

export async function confidentialWorkDocs(db: Queryable, run: RunRecord, rawInput: unknown, messageId: string | null): Promise<Outcome> {
  const input = WorkDocsConfidentialInputSchema.parse(rawInput);
  const userId = run.instructed_by_user_id, projectId = run.project_id, sessionId = run.session_id, spaceId = run.space_id;
  if (!projectId || !sessionId || !userId) return refuse("not_project_conversation", "Only a Project conversation can be marked.");
  return withQueryableTransaction(db, async tx => {
    const trigger = await effectiveRunTrigger(tx, run);
    if (!ATTENDED_TRIGGER_ORIGINS.has(trigger.origin) || trigger.instructedByUserId !== userId) return refuse("unattended_origin", "Only the person themself can mark something confidential.");
    await tx.query(`SELECT 1 FROM projects WHERE space_id=$1 AND id=$2 FOR SHARE`, [spaceId, projectId]);
    await lockProjectMailConsents(tx, spaceId, projectId);
    if (!await canReadProject(tx, spaceId, projectId, userId) || !await loadWorkDocSettings(tx, spaceId, projectId, { lock: "update" })) return refuse("not_project_reader", "The person does not read this Project.");
    const conversation = await projectConversation(tx, spaceId, projectId, sessionId);
    if (!conversation?.readers.includes(userId)) return refuse("conversation_unavailable", "The conversation is no longer available.");
    const alone = conversation.readers.length === 1;
    if (input.operation === "list") {
      const marks = await confidentialMarksOf(tx, spaceId, projectId, userId, alone ? null : sessionId);
      // In a shared conversation only that they exist, not what they cover.
      return { ok: true, marks: marks.map(mark => ({ mark_id: mark.id, kind: mark.kind, marked_at: mark.created_at, ...(alone ? { conversation: mark.conversation_title, preview: mark.preview } : {}) })) };
    }
    if (input.operation === "lift") {
      if (!input.mark_id) return refuse("mark_required", "Name the mark_id from operation list.");
      return await liftConfidentialMark(tx, spaceId, projectId, userId, input.mark_id) ? { ok: true, lifted: input.mark_id, message: "It may be recorded again; what was kept back is looked at again by itself." } : refuse("mark_not_found", "No such mark of this person.");
    }
    if (!input.scope) return refuse("scope_required", "Name exactly what the person called confidential.");
    const marks: Array<{ message: string | null; excerpt: string | null; mail: string | null }> = [];
    if (input.scope === "conversation") marks.push({ message: null, excerpt: null, mail: null });
    else if (input.scope === "mail") {
      const read = input.mail_id && (await tx.query(
        `SELECT 1 FROM agent_data_read_logs l JOIN runs r ON r.id=l.run_id AND r.space_id=l.space_id WHERE l.space_id=$1 AND l.owner_user_id=$2 AND r.session_id=$3 AND l.resource_type='gmail_message' AND l.resource_ids_json ? $4 LIMIT 1`,
        [spaceId, userId, sessionId, input.mail_id])).rows.length;
      if (!read) return refuse("mail_not_read_here", "That mail was not read in this conversation from the person's own mailbox.");
      marks.push({ message: null, excerpt: null, mail: input.mail_id! });
    } else {
      const words = input.scope === "excerpt" ? input.excerpt?.trim() : undefined;
      if (input.scope === "excerpt" && !words) return refuse("excerpt_required", "Give the passage word for word.");
      const id = input.message_id ?? (words ? null : messageId);
      if (!words && !id) return refuse("message_required", "Name the message.");
      const found = (await tx.query<{ id: string; user_id: string | null; role: string }>(
        `SELECT id, user_id, role FROM messages WHERE space_id=$1 AND session_id=$2 AND role IN ('user','assistant') AND ($3::varchar IS NULL OR id=$3) AND ($4::text IS NULL OR strpos(content,$4)>0) ORDER BY created_at DESC LIMIT 50`,
        [spaceId, sessionId, id, words ?? null])).rows;
      if (!found.length) return refuse(words ? "passage_not_found" : "message_not_found", words ? "No message of this conversation has that passage word for word; copy it exactly." : "That message is not in this conversation.");
      // Another person's words are theirs to keep back.
      const theirs = found.filter(row => row.role === "assistant" || row.user_id === userId);
      if (!theirs.length) return refuse("not_theirs", "Somebody else wrote that; only they can keep it back.");
      marks.push(...theirs.map(row => ({ message: row.id, excerpt: words ?? null, mail: null })));
    }
    for (const mark of marks) {
      await tx.query(
        `INSERT INTO project_confidential_marks (id, space_id, project_id, owner_user_id, kind, session_id, message_id, excerpt, mail_message_id, created_by_run_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,clock_timestamp()) ON CONFLICT DO NOTHING`,
        [randomUUID(), spaceId, projectId, userId, input.scope, sessionId, mark.message, mark.excerpt, mark.mail, run.id]);
    }
    const taken = await takeBack(tx, { spaceId, projectId, runId: run.id, userId });
    return { ok: true, scope: input.scope, marked: marks.length, kept_out: "It and what is said from it stay out of the Project's records; everything unrelated goes on being recorded.",
      withdrawn_records: taken.records, removed_passages: taken.passages,
      ...(taken.again ? { organised_again: `${taken.again} other records stood in the same passages; they are written again without it.` } : {}),
      ...(taken.left.length ? { still_in_documents: { documents: taken.left, note: "A passage somebody edited there still says it and was left as they wrote it. Tell the person which, so they can change it; do not say it is gone." } } : {}),
      ...(taken.folders.length ? { still_in_folder_names: { folders: taken.folders, note: "Somebody named these folders themself and the name still says it, to everybody who reads the Project's notes. Tell the person which, so they can rename them." } } : {}),
      ...(taken.look.length ? { written_from_it: { documents: taken.look, note: "These were written from an affected document. Nothing in them visibly says it, but whether they rest on it cannot be told: the person may want to look." } } : {}),
      ...(taken.passages ? { history: "The earlier text is still in those documents' own history; the person can delete a document to remove it entirely." } : {}) };
  });
}
