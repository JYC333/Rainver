import { roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { readTransferMessage } from "../routeUtils/transferMessage.js";
import type { Queryable } from "../routeUtils/common.js";

export async function loadAuthorizedCurrentContextMessage(
  db: Queryable,
  input: {
    messageId: string; spaceId: string; sessionId: string; userId: string; runId: string;
    /** False only to measure the message before a launch; the Delivery itself always locks it. */
    lock?: boolean;
  },
): Promise<{ reference?: string | null; content: string; role: string; created_at: unknown; linked_run_id: string | null } | undefined> {
  // A direct chat message is linked to the Run it started and to every
  // retry of that turn (`retry_run_ids`, appended by the retry route).
  const row = (await db.query<{ shared_from: string | null; content: string; role: string; created_at: unknown; linked_run_id: string | null }>(
    `SELECT message.metadata_json->>'shared_from' AS shared_from, message.content, message.role, message.created_at,
            CASE WHEN COALESCE(message.metadata_json->'retry_run_ids', '[]'::jsonb) ? $5::text
                 THEN $5::text ELSE message.run_id END AS linked_run_id
       FROM messages message
       JOIN sessions session ON session.id=message.session_id AND session.space_id=message.space_id
       LEFT JOIN room_user_members room_member
         ON room_member.room_id=session.room_id AND room_member.space_id=session.space_id
        AND room_member.user_id=$4 AND room_member.status='active'
        AND ${roomConversationAudienceSql("session.space_id", "session.id", "$4")}
      WHERE message.id=$1 AND message.space_id=$2
        AND message.session_id=$3
        AND (
          (message.role='user' AND message.user_id=$4
            AND session.room_id IS NULL AND session.user_id=$4
            AND (message.run_id=$5 OR COALESCE(message.metadata_json->'retry_run_ids', '[]'::jsonb) ? $5::text))
          OR (message.role='user' AND message.user_id=$4
            AND session.room_id IS NOT NULL AND room_member.user_id IS NOT NULL)
          OR (message.role='system'
            AND session.room_id IS NOT NULL AND room_member.user_id IS NOT NULL
            AND message.metadata_json->>'room_display'='internal'
            AND message.metadata_json->>'continuation'='true'
            AND message.metadata_json->>'continuation_requested_by_user_id'=$4)
        )
      ${input.lock === false ? "" : "FOR SHARE OF message"}`,
    [input.messageId, input.spaceId, input.sessionId, input.userId, input.runId],
  )).rows[0];
  if (!row) return undefined;
  const { shared_from, ...message } = row;
  return shared_from === "private_assistant_excerpt"
    ? { ...message, ...readTransferMessage(message.content) } : message;
}
