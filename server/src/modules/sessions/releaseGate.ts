import type { Queryable } from "../routeUtils/common.js";
import { projectReadAccessSql } from "../access/contentAccessSql.js";
import { visibleRoomTranscriptSql } from "./messagePath.js";

/**
 * Whether the person named by `userExpr` reads the direct chat `alias` (a `sessions` row) as its own reads show it
 * (`PgSessionRepository.listSessions`, `getSession` and so `listMessages`): their own active conversation outside any
 * Room, not the WeChat personal conversation, and — when it belongs to a Project — in a Project they read. The browser
 * reads, the personal Assistant's release and every continuation (`readableDirectSessionRoots`) share this one
 * predicate, so a chat archived, deleted or moved out of a Project the person reads is neither listed nor kept.
 */
export function directSessionReadableSql(alias: string, userExpr: string): string {
  return `${alias}.user_id=${userExpr} AND ${alias}.room_id IS NULL AND ${alias}.status='active'
    AND ${alias}.metadata_json->'private_participant' IS DISTINCT FROM 'true'::jsonb
    AND ${alias}.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
    AND (${alias}.project_id IS NULL OR ${projectReadAccessSql(`${alias}.space_id`, `${alias}.project_id`, userExpr)})`;
}

/**
 * Which delivered direct chats (`session`: `sessions.list`, `sessions.get`) and messages of one (`message`:
 * `sessions.messages`) the reader still reads as those reads show them: the chat through `directSessionReadableSql`, a
 * message also still on the chat's visible transcript (the current branch, neither an internal instruction nor
 * retry-superseded: `visibleRoomTranscriptSql`, the predicate the transcript page applies). The release's final
 * judgement and a continuation's at the queue, the bind and history share it (`deliveredRootsUnreadable`), so a chat
 * archived or deleted, a Project the person no longer reads, or a message that left the visible branch since it was
 * read is neither given nor kept — including a record written before this gate existed, whose bare roots are judged
 * the same way. Nothing about an earlier state is pinned: each is judged as it stands now.
 *
 * With `lock`, the chats named directly and those holding the named messages, then the messages, are held `FOR SHARE`
 * in id order — the order their writers take them (an archive or deletion updates the chat row; a branch switch the chat
 * row, then its messages): one committed after a REPEATABLE READ caller's snapshot fails the caller with 40001 (it reads
 * again), and one committing later waits for the caller.
 */
export async function readableDirectSessionRoots(
  db: Queryable, spaceId: string, userId: string,
  roots: { sessions: readonly string[]; messages: readonly string[] }, lock: boolean,
): Promise<{ sessions: Set<string>; messages: Set<string> }> {
  const sessions = [...new Set(roots.sessions)].sort();
  const messages = [...new Set(roots.messages)].sort();
  if (!sessions.length && !messages.length) return { sessions: new Set(), messages: new Set() };
  if (lock) {
    const held = (await db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[])
       UNION SELECT session_id FROM messages WHERE space_id=$1 AND id=ANY($3::varchar[]) ORDER BY 1`,
      [spaceId, sessions, messages])).rows.map(row => row.id);
    await db.query("SELECT id FROM sessions WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, held]);
    if (messages.length) await db.query("SELECT id FROM messages WHERE space_id=$1 AND id=ANY($2::varchar[]) ORDER BY id FOR SHARE", [spaceId, messages]);
  }
  const readableSessions = sessions.length ? (await db.query<{ id: string }>(
    `SELECT chat.id FROM sessions chat
      WHERE chat.space_id=$1 AND chat.id=ANY($2::varchar[]) AND ${directSessionReadableSql("chat", "$3")}`,
    [spaceId, sessions, userId])).rows.map(row => row.id) : [];
  const readableMessages = messages.length ? (await db.query<{ id: string }>(
    `SELECT message.id FROM messages message
       JOIN sessions chat ON chat.id=message.session_id AND chat.space_id=message.space_id
      WHERE message.space_id=$1 AND message.id=ANY($2::varchar[]) AND ${directSessionReadableSql("chat", "$3")}
        AND ${visibleRoomTranscriptSql({ alias: "message", spaceParam: "chat.space_id", sessionParam: "chat.id" })}`,
    [spaceId, messages, userId])).rows.map(row => row.id) : [];
  return { sessions: new Set(readableSessions), messages: new Set(readableMessages) };
}
