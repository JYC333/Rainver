import type { Queryable } from "../routeUtils/common.js";
import { roomAudienceMemberSql, roomConversationAudienceSql } from "./contentAccessSql.js";

/**
 * Who can actually read what happens in a Room.
 *
 * For a limited Room that is its roster. For the **mainline** it is every
 * Project reader, and the roster is only the subset who have opened the
 * Project — `getProjectMainline` enrols people on first open rather than
 * syncing membership. Reading the roster for a mainline therefore understates
 * its audience, and understating it here is exactly a missed disclosure: a
 * copy would land with no confirmation and become readable the moment a
 * colleague first opens the Project.
 */
export async function roomAudience(
  db: Queryable,
  spaceId: string,
  room: { id: string; project_id: string; is_mainline: boolean },
  /**
   * The conversation, when the question is about one: a conversation frozen
   * to an earlier audience (`room_conversation_audiences`) is read by fewer
   * people than its Room. Omitting it answers for the Room, which is never
   * narrower — safe for "who would see this", wrong for "who already saw it".
   */
  sessionId: string | null = null,
): Promise<string[]> {
  const audience = await roomAudienceOfRoom(db, spaceId, room);
  if (!sessionId || !audience.length) return audience;
  const admitted = await db.query<{ user_id: string }>(
    `SELECT candidate.user_id
       FROM unnest($3::varchar[]) AS candidate(user_id)
      WHERE ${roomConversationAudienceSql("$1::varchar", "$2::varchar", "candidate.user_id")}`,
    [spaceId, sessionId, audience],
  );
  const kept = new Set(admitted.rows.map((row) => row.user_id));
  return audience.filter((userId) => kept.has(userId));
}

async function roomAudienceOfRoom(
  db: Queryable,
  spaceId: string,
  room: { id: string; project_id: string; is_mainline: boolean },
): Promise<string[]> {
  // `roomAudienceMemberSql`: every Project reader for the mainline; for a
  // limited Room the roster **and** Project readability, which is what the
  // conversation read itself requires — not the roster alone. Removing
  // somebody from a Project deletes their `project_members` row and leaves
  // every `room_user_members` row active, so a roster-only audience counts
  // people who can no longer read anything here. Do not drop the predicate:
  // one rule change would turn the warning into a missed disclosure. The
  // audience labels read the same predicate.
  const members = await db.query<{ user_id: string }>(
    `SELECT audience_user.id AS user_id
       FROM rooms audience_room
       JOIN users audience_user ON ${roomAudienceMemberSql("audience_room", "audience_user")}
      WHERE audience_room.space_id = $1 AND audience_room.id = $2 AND audience_room.project_id = $3`,
    [spaceId, room.id, room.project_id],
  );
  return members.rows.map((row) => row.user_id);
}
