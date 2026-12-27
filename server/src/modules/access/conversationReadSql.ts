import { assertSqlIdentifier, projectReadAccessSql, roomConversationAudienceSql } from "./contentAccessSql.js";
import { visibleRoomTranscriptSql } from "./messagePath.js";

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
 * One exact version of an Agent's reply (`message`, a `messages` row), as its
 * reading subject names it: the attempt that wrote it, its text, and whether it
 * asks the person something.
 */
export function replyRevisionSql(message: string, attemptId: string): string {
  assertSqlIdentifier(message, "message");
  return `md5(COALESCE(${attemptId},'') || ${message}.content || COALESCE(${message}.metadata_json->>'awaiting_answer','false'))`;
}

/**
 * Whether the person named by `user` reads the Agent reply `message` where it
 * was given, by the rules its reading subject follows: in a conversation they
 * read that is not a private channel, on the branch that conversation now shows,
 * neither internal nor replaced by a retry. Reading the reply's Run grants none
 * of this. `AgentAttentionRepository.facts` applies the same rules to a whole
 * list, with each conversation's head resolved once.
 */
export function attentionReplyReadSql(message: string, user: string): string {
  assertSqlIdentifier(message, "message");
  return `EXISTS (SELECT 1 FROM sessions reply_session
      WHERE reply_session.id=${message}.session_id AND reply_session.space_id=${message}.space_id
        AND reply_session.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
        AND reply_session.metadata_json->'private_participant' IS DISTINCT FROM 'true'::jsonb
        AND ${attentionSessionReadSql("reply_session", user)})
    AND ${visibleRoomTranscriptSql({ alias: message, spaceParam: `${message}.space_id`, sessionParam: `${message}.session_id` })}`;
}
