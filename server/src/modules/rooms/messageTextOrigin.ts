import type { RoomMessageTextOrigin } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";

/** The digest a text origin is bound to: of the message's stored text, as PostgreSQL holds it. */
const contentDigestSql = (alias: string) => `encode(sha256(convert_to(${alias}.content, 'UTF8')), 'hex')`;

/**
 * Records how the text of a person's Room message was entered (`room_message_text_origins`), in the transaction that
 * wrote the message, as the sender's own composer described it for this send (`SendRoomMessageRequest.text_origin`).
 * Only the Room send writes it, and only for a message it has just written with no input parts: the row is bound to the
 * message's author, conversation and the digest of its stored text, read from the row itself, so it never describes a
 * text other than the one written. Nothing is recorded without a description. It is a description, never a proof of
 * where the text came from: no read is admitted or refused by it (what the personal Assistant's model may be given is
 * `modelRoomMessageSql`, by what the server itself recorded).
 */
export async function recordRoomMessageTextOrigin(db: Queryable, input: {
  spaceId: string; sessionId: string; messageId: string; authorUserId: string; origin: RoomMessageTextOrigin;
}): Promise<void> {
  const written = await db.query(
    `INSERT INTO room_message_text_origins (message_id, space_id, session_id, author_user_id, origin, content_sha256, created_at)
     SELECT message.id, message.space_id, message.session_id, message.user_id, $5, ${contentDigestSql("message")}, now()
       FROM messages message
      WHERE message.id=$1 AND message.space_id=$2 AND message.session_id=$3 AND message.user_id=$4
        AND message.role='user' AND message.sender_agent_id IS NULL`,
    [input.messageId, input.spaceId, input.sessionId, input.authorUserId, input.origin],
  );
  if (written.rowCount !== 1) throw new Error("The Room message's text origin could not be recorded with it");
}
