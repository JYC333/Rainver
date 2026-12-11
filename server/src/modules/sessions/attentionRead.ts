import { assertSqlIdentifier, projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgConversationExecutionContextRepository } from "./executionContextRepository.js";

/** The Session reader's source gate for aggregate projections. Run visibility
 * alone does not grant access to another person's direct conversation.
 */
export function attentionSessionReadSql(alias: string, user: string): string {
  assertSqlIdentifier(alias,"alias");
  return `${alias}.status='active'
    AND (${alias}.project_id IS NULL OR ${projectReadAccessSql(`${alias}.space_id`,`${alias}.project_id`,user)})
    AND ((${alias}.room_id IS NULL AND ${alias}.user_id=${user}) OR EXISTS (
      SELECT 1 FROM rooms session_room JOIN room_user_members session_member
        ON session_member.space_id=session_room.space_id AND session_member.room_id=session_room.id
        AND session_member.user_id=${user} AND session_member.status='active'
      WHERE session_room.id=${alias}.room_id AND session_room.space_id=${alias}.space_id AND session_room.status='active'
    ) AND ${roomConversationAudienceSql(`${alias}.space_id`, `${alias}.id`, user)})`;
}

/**
 * One conversation read outside its own page, checked before any of its data
 * is read: the source Space's active-membership gate (`listReadableSpaces`),
 * the conversation channel's own visibility (`getVisibleSession`, which keeps
 * a person's WeChat conversation out as the Session pages do) and the
 * aggregate Session gate above. Every refusal is the same 404, so a missing,
 * foreign, revoked or WeChat conversation cannot be told apart.
 */
export async function assertConversationReadable(db: Queryable, spaceId: string, userId: string, sessionId: string): Promise<void> {
  const missing = () => new HttpError(404, "Conversation not found");
  if (!(await listReadableSpaces(db, userId, [spaceId])).length) throw missing();
  if (!await new PgConversationExecutionContextRepository(db).getVisibleSession({ spaceId, userId }, sessionId, { excludeWechatPersonal: true })) throw missing();
  const readable = await db.query(`SELECT 1 FROM sessions s WHERE s.space_id=$1 AND s.id=$2 AND ${attentionSessionReadSql("s", "$3")}`, [spaceId, sessionId, userId]);
  if (!readable.rows.length) throw missing();
}
