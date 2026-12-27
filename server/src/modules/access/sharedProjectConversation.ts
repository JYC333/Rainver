import { runAudience, UNKNOWN_AUDIENCE } from "../plugins/runAudience.js";
import { canReadProject } from "./projectContentRead.js";
import type { Queryable } from "../routeUtils/common.js";
import type { ConversationRun } from "./personAloneConversation.js";

/**
 * The Project of a Run's conversation that others read too: a Room or the mainline, even while `person` is its only
 * reader, since its history is shown to whoever joins later. The conversation is active, `person` reads its Project, and
 * so does everybody else who reads the conversation. An answer there may therefore hold only what every reader of the
 * Project can see. Null for anything else, and for what cannot be confirmed: a conversation of the Space, a reader outside
 * the Project, a missing or ended conversation, an unknown audience. Ask `personAloneConversation` first.
 */
export async function sharedProjectConversation(db: Queryable, run: ConversationRun, person: string): Promise<{ projectId: string } | null> {
  const session = run.session_id === null ? null : (await db.query<{ project_id: string | null; status: string }>(
    `SELECT project_id,status FROM sessions WHERE id=$1 AND space_id=$2`, [run.session_id, run.space_id])).rows[0];
  if (run.session_id !== null && (!session || session.status !== "active")) return null;
  if (run.project_id && session?.project_id && run.project_id !== session.project_id) return null;
  const projectId = run.project_id ?? session?.project_id ?? null;
  if (!projectId || !await canReadProject(db, run.space_id, projectId, person)) return null;
  const readers = await runAudience(db, { spaceId: run.space_id, visibility: run.visibility, ownerUserId: run.owner_user_id, sessionId: run.session_id, runId: run.id });
  if (readers.includes(UNKNOWN_AUDIENCE) || !readers.includes(person)) return null;
  for (const reader of readers) if (!await canReadProject(db, run.space_id, projectId, reader)) return null;
  return { projectId };
}
