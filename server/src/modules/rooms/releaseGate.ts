import type { Queryable } from "../routeUtils/common.js";
import { projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { visibleRoomTranscriptSql } from "../sessions/messagePath.js";
import { modelRoomMessageSql } from "./modelTranscript.js";

/**
 * Whether the person named by `userExpr` reads the Room conversation `alias` (a `sessions` row) as the Room's own
 * conversation reads do (`RoomService.listConversations` / `listMessages`): an active conversation of an active Room of
 * the same Project, the person on that Room's active roster (`getVisibleRoom`), its Project read by them, and the
 * person inside the conversation's own audience (a conversation frozen without them stays out). The content-egress
 * notice of a Room conversation (`room_conversation`, and a WeChat lookup's `conversation` in a Room) is judged by this
 * predicate too (`egressNotificationPointers`).
 */
export function roomConversationReadableSql(alias: string, userExpr: string): string {
  return `${alias}.room_id IS NOT NULL AND ${alias}.status='active'
    AND EXISTS (SELECT 1 FROM rooms conversation_room
                  JOIN room_user_members conversation_member ON conversation_member.space_id=conversation_room.space_id
                   AND conversation_member.room_id=conversation_room.id
                   AND conversation_member.user_id=${userExpr} AND conversation_member.status='active'
                 WHERE conversation_room.space_id=${alias}.space_id AND conversation_room.id=${alias}.room_id
                   AND conversation_room.project_id=${alias}.project_id AND conversation_room.status='active')
    AND ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userExpr)}
    AND ${roomConversationAudienceSql(`${alias}.space_id`, `${alias}.id`, userExpr)}`;
}

/**
 * Whether the person reads the Room message `alias` as its conversation's transcript shows it to them: a message a
 * person wrote (`role = 'user'`), still on the conversation's visible human transcript (the current branch, neither an
 * internal instruction nor retry-superseded: `visibleRoomTranscriptSql`), in a conversation they read
 * (`roomConversationReadableSql`). A member's content-egress notice naming a message is judged by this alone
 * (`egressNotificationPointers`), so a notice is shown only while the message is on the branch the member reads now;
 * what the model is given is judged by `modelRoomMessageSql` beside it.
 */
export function roomMessageReadableSql(alias: string, conversationAlias: string, userExpr: string): string {
  return `${alias}.role='user' AND ${alias}.session_id=${conversationAlias}.id AND ${alias}.space_id=${conversationAlias}.space_id
    AND ${visibleRoomTranscriptSql({ alias, spaceParam: `${conversationAlias}.space_id`, sessionParam: `${conversationAlias}.id` })}
    AND ${roomConversationReadableSql(conversationAlias, userExpr)}`;
}

/**
 * Which delivered Room conversations (`room_conversation`, `rooms.conversations`) and Room messages (`room_message`,
 * `rooms.conversation_messages`) the reader still reads as the Room shows them: the release's final
 * judgement and a continuation's share this (`deliveredRootsUnreadable`), so a conversation archived, deleted or moved
 * out of reach, a reader removed from its Room or Project, or a message that left the visible transcript since it was
 * read is neither given nor kept; a message is held only while the model may be given it at all (`modelRoomMessageSql`:
 * a person's message, its text shown and copied from no private source). Each is judged as it stands now; nothing about the person's
 * earlier grant is pinned here (the Team reader authority pins the Room and Project generations).
 *
 * With `lock`, the Rooms of those conversations, then the conversations, then the messages are held `FOR SHARE` in id
 * order — the order the Room writers take them (the Room `FOR NO KEY UPDATE` under `requireRoom`, then the
 * conversation's row and its messages): an archive, a deletion, a branch or head change committed after a REPEATABLE
 * READ caller's snapshot fails the caller with 40001 (it reads again), and one committing later waits for the caller.
 */
export async function readableRoomConversationRoots(
  db: Queryable, spaceId: string, userId: string,
  roots: { conversations: readonly string[]; messages: readonly string[] }, lock: boolean,
): Promise<{ conversations: Set<string>; messages: Set<string> }> {
  const conversations = [...new Set(roots.conversations)].sort();
  const messages = [...new Set(roots.messages)].sort();
  if (!conversations.length && !messages.length) return { conversations: new Set(), messages: new Set() };
  if (lock) {
    // The conversations named directly and those holding the named messages, by the rows as they stand.
    const sessions = (await db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[])
       UNION SELECT session_id FROM messages WHERE space_id=$1 AND id=ANY($3::varchar[]) ORDER BY 1`,
      [spaceId, conversations, messages])).rows.map(row => row.id);
    await db.query(
      `SELECT id FROM rooms WHERE space_id=$1
          AND id IN (SELECT room_id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[]) AND room_id IS NOT NULL)
        ORDER BY id FOR SHARE`, [spaceId, sessions]);
    await db.query("SELECT id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, sessions]);
    if (messages.length) await db.query("SELECT id FROM messages WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, messages]);
  }
  const readableConversations = conversations.length ? (await db.query<{ id: string }>(
    `SELECT conversation.id FROM sessions conversation
      WHERE conversation.space_id=$1 AND conversation.id=ANY($2::varchar[])
        AND ${roomConversationReadableSql("conversation", "$3")}`,
    [spaceId, conversations, userId])).rows.map(row => row.id) : [];
  const readableMessages = messages.length ? (await db.query<{ id: string }>(
    `SELECT message.id FROM messages message
       JOIN sessions conversation ON conversation.id=message.session_id AND conversation.space_id=message.space_id
      WHERE message.space_id=$1 AND message.id=ANY($2::varchar[])
        AND ${roomMessageReadableSql("message", "conversation", "$3")} AND ${modelRoomMessageSql("message")}`,
    [spaceId, messages, userId])).rows.map(row => row.id) : [];
  return { conversations: new Set(readableConversations), messages: new Set(readableMessages) };
}
