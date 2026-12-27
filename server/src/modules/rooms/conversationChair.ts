import type { Queryable } from "../routeUtils/common.js";

/** The recorded chair seat, after the caller has established Conversation authority. */
export async function conversationChair(db: Queryable, spaceId: string, sessionId: string): Promise<string | null> {
  return (await db.query<{chair: string | null}>(
    "SELECT metadata_json->>'chair_agent_id' AS chair FROM sessions WHERE space_id=$1 AND id=$2 AND room_id IS NOT NULL",
    [spaceId, sessionId],
  )).rows[0]?.chair ?? null;
}
