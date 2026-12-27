import type { MessageOut } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { getConversationForBackendSelection } from "./sessionRecordRead.js";
import { insertAttributedMessage } from "./messageAppend.js";
import { messageToOut, type MessageRow } from "./messageProjection.js";

/** Append a server-authored execution notice once under the Conversation's access rule. */
export async function addExecutionSystemEvent(
  db: Queryable,
  spaceId: string,
  userId: string,
  sessionId: string,
  input: {
    event: string;
    eventKey: string;
    content: string;
    details: Record<string, unknown>;
  },
): Promise<MessageOut | null> {
  const session = await getConversationForBackendSelection(db, spaceId, userId, sessionId);
  if (!session) return null;
  const existing = await db.query<MessageRow>(
    `SELECT id, session_id, space_id, user_id, sender_agent_id, role,
            content, metadata_json, parent_message_id, run_id, discussion_id, created_at
       FROM messages
      WHERE space_id = $1 AND session_id = $2 AND role = 'system'
        AND metadata_json->>'room_display' = 'system_notice'
        AND metadata_json->>'execution_event' = $3
        AND metadata_json->>'execution_event_key' = $4
      ORDER BY created_at ASC, id ASC
      LIMIT 1`,
    [spaceId, sessionId, input.event, input.eventKey],
  );
  if (existing.rows[0]) return messageToOut(existing.rows[0]);
  return insertAttributedMessage(db, spaceId, userId, sessionId, {
    role: "system",
    content: input.content,
    metadata: {
      room_display: "system_notice",
      execution_event: input.event,
      execution_event_key: input.eventKey,
      execution_details: input.details,
    },
  });
}
