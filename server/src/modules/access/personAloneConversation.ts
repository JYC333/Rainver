import type { Queryable } from "../routeUtils/common.js";
import { runAudience } from "../plugins/runAudience.js";
import { canReadProject } from "./projectContentRead.js";

/** The stored Run columns the check reads. */
export interface ConversationRun {
  id: string; space_id: string; project_id: string | null; visibility: string; owner_user_id: string | null; session_id: string | null;
}

/**
 * Whether `person` is, and stays, the only reader of a Run's conversation: the test an owner-only answer (their mailbox
 * addresses, a monitor's rule, their own monitoring status) must pass before it is written into a reply.
 *
 * Decided from what the conversation is, never from how many people read it today. A Room or a Project mainline is
 * shared even while this person is its only reader: its history is shown to whoever joins later (ADR 0018 §6). So the
 * Run must be private and theirs, in a conversation (a Run without one is no private chat); that conversation their own
 * ordinary one (no Room) and active; the Run and its conversation on the same Project or both on none, a Project the
 * person still reads; and the Run's whole audience (`runAudience`) that person alone. Anything that cannot be confirmed
 * — no conversation, a missing or ended one, a Project they no longer read — is not alone.
 *
 * Returns the conversation's Project (null outside any Project), or null when it is not theirs alone. Whose turn it is
 * (their own `manual` message) is the caller's check.
 */
export async function personAloneConversation(db: Queryable, run: ConversationRun, person: string): Promise<{ projectId: string | null } | null> {
  if (run.visibility !== "private" || run.owner_user_id !== person || !run.session_id) return null;
  const session = (await db.query<{ room_id: string | null; project_id: string | null; user_id: string | null; status: string }>(
    `SELECT room_id,project_id,user_id,status FROM sessions WHERE id=$1 AND space_id=$2`, [run.session_id, run.space_id])).rows[0];
  if (!session || session.status !== "active" || session.room_id !== null || session.user_id !== person) return null;
  if (run.project_id !== session.project_id) return null;
  const projectId = session.project_id;
  if (projectId && !await canReadProject(db, run.space_id, projectId, person)) return null;
  const readers = await runAudience(db, { spaceId: run.space_id, visibility: run.visibility, ownerUserId: run.owner_user_id, sessionId: run.session_id, runId: run.id });
  return readers.length === 1 && readers[0] === person ? { projectId } : null;
}
