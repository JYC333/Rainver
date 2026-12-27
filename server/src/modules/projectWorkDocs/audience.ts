import type { WorkDocAudience } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { runAudience, UNKNOWN_AUDIENCE } from "../plugins/dataAccess.js";
import { canReadProject, projectReaderIds } from "../projects/access.js";
import { contentAccessLevelSql, contentAccessSql, roomRunReadAccessSql } from "../access/contentAccessSql.js";
import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { isRoomTurnProjectContent, readRunContextTaint } from "../runs/contextTaint.js";

const RUN_ACCESS = contentResourceDefinition("run")!;

/**
 * Who may see what a work-document entry says.
 *
 * Writing a conversation's content into a Project document shows it to every
 * Project reader, so it is `project` only when each of them already reads the
 * conversation. Anything narrower — a direct chat, a limited Room audience, a
 * Run shared with selected people — stays `private` to the person whose turn
 * produced it. An audience that cannot be resolved is never `project`.
 */
export async function audienceForReaders(db: Queryable, spaceId: string, projectId: string, readers: readonly string[]): Promise<WorkDocAudience> {
  if (!readers.length || readers.includes(UNKNOWN_AUDIENCE)) return "private";
  const present = new Set(readers);
  const projectReaders = await projectReaderIds(db, spaceId, projectId);
  if (!projectReaders.length) return "private";
  return projectReaders.every(id => present.has(id)) ? "project" : "private";
}

export interface ConversationRunFacts {
  id: string;
  space_id: string;
  visibility: string;
  owner_user_id: string | null;
  session_id: string | null;
}

/**
 * Who actually reads one Run: its candidate audience (`runAudience`) asked of
 * the Run's own read gate at the full level, without oversight, and — for a
 * Room Run — of the Room gate (`roomRunReadAccessSql`): a selected-user grant
 * does not survive leaving the Room or its Project, and a Run of a conversation
 * frozen to an earlier audience stays inside it. A Project direct turn's Run
 * is `space_shared`, but only the Space members who read its Project read it —
 * a Space member outside the Project is neither a reader to filter for nor one
 * to audit. An audience that cannot be resolved answers unknown.
 */
export async function runReaders(db: Queryable, run: ConversationRunFacts): Promise<string[]> {
  const candidates = await runAudience(db, { spaceId: run.space_id, visibility: run.visibility, ownerUserId: run.owner_user_id, sessionId: run.session_id, runId: run.id });
  if (candidates.includes(UNKNOWN_AUDIENCE)) return [UNKNOWN_AUDIENCE];
  if (!candidates.length) return [];
  const rows = await db.query<{ user_id: string }>(
    `SELECT candidate.user_id FROM unnest($3::varchar[]) AS candidate(user_id)
       JOIN runs r ON r.space_id=$1 AND r.id=$2
      WHERE ${contentAccessSql({ definition: RUN_ACCESS, alias: "r", userExpr: "candidate.user_id", includeOversight: false })}
        AND ${contentAccessLevelSql({ definition: RUN_ACCESS, alias: "r", userExpr: "candidate.user_id", includeOversight: false })} = 'full'
        AND ${roomRunReadAccessSql("r.id", "r.space_id", "candidate.user_id")}`,
    [run.space_id, run.id, candidates],
  );
  return rows.rows.map(row => row.user_id).sort();
}

/** One live conversation of a Project and who reads its history. */
export interface ProjectConversation {
  id: string;
  user_id: string | null;
  room_id: string | null;
  status: string;
  /** Its Room audience, or the direct chat's person; may hold `UNKNOWN_AUDIENCE`. */
  readers: string[];
}

/**
 * The conversation as it is now: a live (not deleted) session of exactly this
 * Project, with the people who read its history. Null when it is gone, in the
 * trash or belongs to another Project — such a source admits nobody. A Room
 * conversation has no owner of its own and is read by its Room audience alone
 * (`roomAudience` with the conversation: the mainline's Project readers, a
 * limited Room's active roster in the Project, a frozen conversation's
 * recorded people), never by a person added beside it. A direct chat is its
 * person's.
 */
export async function projectConversation(db: Queryable, spaceId: string, projectId: string, sessionId: string | null): Promise<ProjectConversation | null> {
  if (!sessionId) return null;
  const session = (await db.query<{ id: string; user_id: string | null; room_id: string | null; status: string }>(
    `SELECT id, user_id, room_id, status FROM sessions WHERE space_id=$1 AND id=$2 AND project_id=$3 AND deleted_at IS NULL AND status <> 'deleted'`,
    [spaceId, sessionId, projectId],
  )).rows[0];
  if (!session) return null;
  return { ...session, readers: await runAudience(db, { spaceId, visibility: "private", ownerUserId: session.room_id ? null : session.user_id, sessionId: session.id }) };
}

const unknown = (readers: readonly string[]) => !readers.length || readers.includes(UNKNOWN_AUDIENCE);

/**
 * Who reads what one turn said: the people who read both its conversation and
 * its Run. Captured content may reach no one beyond either; an unknown side
 * answers unknown.
 */
export function turnReaders(conversation: readonly string[], run: readonly string[]): string[] {
  if (unknown(conversation) || unknown(run)) return [UNKNOWN_AUDIENCE];
  const both = new Set(run);
  return conversation.filter(id => both.has(id));
}

/**
 * Who reads what one captured turn can say, and what that rests on.
 *
 * A Room Run is `selected_users`, granted to the Room's roster when it starts;
 * the mainline enrols people when they first open it, and a person who joins
 * later never receives an older Run's grant, while the conversation itself is
 * read by every Project reader. What the Run alone holds (tool results, reads,
 * its log) stays inside the Run's readers: `conversation ∩ Run` (`run`).
 *
 * Only when the Run's recorded context is its own Room turn and nothing else —
 * the person's message without attachments, its instruction, the Agent's
 * identity and prompt, the Project brief — or that and the Project work
 * documents the gate proved all of them read (`isRoomTurnProjectContent`) — is everything it can say already the
 * conversation's: then the conversation's readers read it (`conversation`).
 * The fact is merge-only, so a later read only narrows the answer. A turn
 * whose Run read anything more, or whose summary is missing or incomplete,
 * stays on `run`.
 */
export async function capturedTurnReaders(db: Queryable, conversation: ProjectConversation, run: ConversationRunFacts): Promise<{ readers: string[]; basis: "conversation" | "run" }> {
  const byRun = turnReaders(conversation.readers, await runReaders(db, run));
  if (!conversation.room_id || unknown(conversation.readers)) return { readers: byRun, basis: "run" };
  if (!isRoomTurnProjectContent(await readRunContextTaint(db, run.space_id, run.id))) return { readers: byRun, basis: "run" };
  return { readers: [...conversation.readers].sort(), basis: "conversation" };
}

/**
 * Who sees what a tool returns into a turn: everyone who reads its Run's output
 * or the conversation it is replied into. An unknown side answers unknown.
 */
export function outputReaders(conversation: readonly string[], run: readonly string[]): string[] {
  if (unknown(conversation) || unknown(run)) return [UNKNOWN_AUDIENCE];
  return [...new Set([...conversation, ...run])].sort();
}

/**
 * Whether the conversation is the person's own direct chat of this Project,
 * decided by what it is, never by how many people read it today: an ordinary
 * conversation (no Room — a Room stays shared even when one member is left,
 * and its history belongs to everyone who spoke there), started by this person,
 * active, in a Project they still read, and read by nobody else. Only such a
 * conversation's private entries may be backfilled, read back or shared.
 */
export async function ownDirectConversation(db: Queryable, spaceId: string, projectId: string, conversation: ProjectConversation | null, userId: string): Promise<boolean> {
  if (!conversation || conversation.room_id !== null || conversation.user_id !== userId || conversation.status !== "active") return false;
  if (conversation.readers.length !== 1 || conversation.readers[0] !== userId) return false;
  return canReadProject(db, spaceId, projectId, userId);
}

/** The same, looked up by the conversation's id. */
export async function ownDirectConversationById(db: Queryable, spaceId: string, projectId: string, sessionId: string | null, userId: string): Promise<boolean> {
  return ownDirectConversation(db, spaceId, projectId, await projectConversation(db, spaceId, projectId, sessionId), userId);
}

/**
 * Whether a private entry of this conversation may be confirmed for the Project by its owner: their own direct chat,
 * or a conversation every Project reader reads, where it was kept back for its sources and not for who reads it.
 */
export async function mayShareFrom(db: Queryable, spaceId: string, projectId: string, sessionId: string | null, restriction: string | null, userId: string): Promise<boolean> {
  const conversation = await projectConversation(db, spaceId, projectId, sessionId);
  if (await ownDirectConversation(db, spaceId, projectId, conversation, userId)) return true;
  return Boolean(conversation && restriction && restriction !== "conversation_audience" && conversation.readers.includes(userId))
    && await canReadProject(db, spaceId, projectId, userId) && await audienceForReaders(db, spaceId, projectId, conversation!.readers) === "project";
}

/** A Project Run a Task was dispatched to, outside any conversation. */
export function isDispatchedTaskRun(run: { session_id?: string | null; contract_snapshot_json?: unknown }): boolean {
  const source = (run.contract_snapshot_json as { source?: { kind?: unknown } } | null | undefined)?.source;
  return !run.session_id && source?.kind === "task";
}
