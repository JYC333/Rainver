import type { Queryable } from "../routeUtils/common.js";

/** Serializes a conversation's queue with its discussion's advances and with sends that may queue. */
export async function lockRoomConversationQueue(db: Queryable, spaceId: string, sessionId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`room-discussion:${spaceId}:${sessionId}`]);
}

export async function hasQueuedRoomMessage(db: Queryable, spaceId: string, sessionId: string): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM room_queued_messages WHERE space_id = $1 AND session_id = $2 AND status = 'queued' LIMIT 1`,
    [spaceId, sessionId],
  );
  return (result.rowCount ?? 0) > 0;
}
