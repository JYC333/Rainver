import { attentionSessionReadSql } from "../access/conversationReadSql.js";
export { attentionSessionReadSql, attentionReplyReadSql, replyRevisionSql } from "../access/conversationReadSql.js";
import { listReadableSpaces } from "../access/readableSpaces.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { PgConversationExecutionContextRepository } from "./executionContextRepository.js";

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
