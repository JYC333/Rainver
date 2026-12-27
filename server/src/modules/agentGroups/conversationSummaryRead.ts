import type { Queryable } from "../routeUtils/common.js";
import type { ConversationAgent } from "../sessions/accountChoice.js";

/**
 * What a new CLI session is given of the conversation it continues
 * (`modules/rooms.md`, "Conversation accounts"). The summary is Rainver's own
 * Artifact and the messages are the conversation's, so neither depends on the
 * account, the CLI session or the Host that held the earlier context. A
 * person's explicit reset ends what may be carried.
 */
export interface ConversationSummary { id: string; run_id: string; created_at: string; covers_until: string }

/** The latest summary this Agent wrote of this conversation, on whichever account, after `since`. */
export async function latestConversationSummary(db: Queryable, target: ConversationAgent, since: string | null): Promise<ConversationSummary | null> {
  const row = (await db.query<{ id: string; run_id: string; created_at: Date; covers_until: Date }>(
    `SELECT summary.id, summary.run_id, summary.created_at, source.created_at AS covers_until
       FROM artifacts summary
       JOIN runs source ON source.id = summary.run_id AND source.space_id = summary.space_id
       JOIN host_threads thread ON thread.id = source.host_task_thread_id AND thread.delegation_id IS NULL
      WHERE summary.space_id = $1 AND summary.artifact_type = 'agent_handoff'
        AND source.session_id = $2 AND source.agent_id = $3 AND source.status IN ('succeeded', 'degraded')
        AND ($4::timestamptz IS NULL OR source.created_at > $4::timestamptz)
      ORDER BY source.created_at DESC, summary.created_at DESC LIMIT 1`,
    [target.spaceId, target.sessionId, target.agentId, since],
  )).rows[0];
  return row ? { ...row, created_at: row.created_at.toISOString(), covers_until: row.covers_until.toISOString() } : null;
}

/** When the Run that wrote a summary was asked for it: what came later is not in it. */
export async function summaryCoversUntil(db: Queryable, spaceId: string, artifactId: string): Promise<string | null> {
  const row = (await db.query<{ created_at: Date }>(
    "SELECT source.created_at FROM artifacts summary JOIN runs source ON source.id = summary.run_id AND source.space_id = summary.space_id WHERE summary.space_id = $1 AND summary.id = $2",
    [spaceId, artifactId],
  )).rows[0];
  return row?.created_at.toISOString() ?? null;
}
