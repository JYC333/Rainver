import { PgRoomRepository } from "./repository.js";
import type { RoomIdentity } from "./service.js";
import type { QueuedRoomMessage, RoomMessageTextOrigin } from "@rainver/protocol";
import { randomUUID } from "node:crypto";
import { HttpError, type Queryable, withQueryableTransaction } from "../routeUtils/common.js";
import { PgJobQueueRepository } from "../jobs/repository.js";
import type { AgentGroupMessageRecipientSegment } from "../agentGroups/service.js";

/**
 * A person's message sent while the conversation's turn is taken waits for
 * the next turn boundary instead of being refused.
 *
 * It waits in `room_queued_messages`, outside the message tree: nothing that
 * reads the conversation — a prompt, a replay, a summary — sees it, and it
 * takes its place in the timeline only when it is posted after the current
 * turn. Its saved request names the exact discussion it joins, or none for
 * an ordinary interjection; release timing cannot change that choice. A joined
 * message waits for the current discussion wave to advance, then becomes a
 * new first round. A message that cannot be posted stays
 * visible to its sender as failed, with the reason, until they dismiss it.
 * Every queued message also has a release job behind it, so one survives a
 * restart between a turn's completion and its release.
 */
export interface QueuedRow {
  id: string;
  space_id: string;
  room_id: string;
  session_id: string;
  user_id: string;
  content: string;
  request_json: unknown;
  status: QueuedRoomMessage["status"];
  released_message_id: string | null;
  failure_reason: string | null;
  created_at: unknown;
}

/** The send request a queued message is posted with, exactly as it was made. */
export interface QueuedSendRequest {
  routing_mode: "direct" | "agent_coordination";
  recipient_segments: AgentGroupMessageRecipientSegment[] | null;
  coordination_target_agent_ids?: string[] | null;
  focus_refs: Array<{ type: "task"; id: string }> | null;
  backends: Array<{ agent_id: string; runtime_profile_id: string; session_config?: unknown[] }>;
  discussion_id?: string | null;
  external_input?: true;
  /** The sender's composer's declaration of where the text came from, recorded when the message is posted. */
  text_origin?: RoomMessageTextOrigin;
}

export const ROOM_QUEUED_MESSAGE_RELEASE_JOB = "room_queued_message_release";

const RELEASE_JOB_DELAY_MS = 5_000;

export const COLUMNS = `id, space_id, room_id, session_id, user_id, content, request_json, status,
  released_message_id, failure_reason, created_at`;

export async function enqueueRoomMessage(
  db: Queryable,
  input: { spaceId: string; roomId: string; sessionId: string; userId: string; content: string; request: QueuedSendRequest },
): Promise<QueuedRoomMessage> {
  const result = await db.query<QueuedRow>(
    `INSERT INTO room_queued_messages (id, space_id, room_id, session_id, user_id, content, request_json, status, created_at, updated_at)
     SELECT $1,$2,$3,$4,$5,$6,$7::jsonb,'queued',stamp,stamp FROM (SELECT clock_timestamp() AS stamp) clock
     RETURNING ${COLUMNS}`,
    [randomUUID(), input.spaceId, input.roomId, input.sessionId, input.userId, input.content, JSON.stringify(input.request)],
  );
  await new PgJobQueueRepository(db).enqueue({
    job_type: ROOM_QUEUED_MESSAGE_RELEASE_JOB,
    space_id: input.spaceId,
    user_id: null,
    payload: { session_id: input.sessionId },
    scheduled_at: new Date(Date.now() + RELEASE_JOB_DELAY_MS),
  });
  return queuedOut(result.rows[0]!);
}

/** Withdraw external inputs that have not reached the Room transcript. */
export async function withdrawQueuedExternalInputs(db: Queryable, userId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  await db.query(
    `UPDATE room_queued_messages SET status='withdrawn', updated_at=now()
       WHERE id=ANY($1::varchar[]) AND user_id=$2 AND status='queued'`, [ids, userId],
  );
}

/**
 * What waits in a conversation, oldest first — shown to every member, since
 * it is what someone said — and, to its sender only, what could not be
 * posted and they have not dismissed.
 */
export async function listQueuedRoomMessages(db: Queryable, spaceId: string, sessionId: string, viewerUserId: string): Promise<QueuedRoomMessage[]> {
  const result = await db.query<QueuedRow>(
    `SELECT ${COLUMNS} FROM room_queued_messages
      WHERE space_id = $1 AND session_id = $2
        AND (status = 'queued' OR (status = 'failed' AND user_id = $3))
      ORDER BY created_at, id`,
    [spaceId, sessionId, viewerUserId],
  );
  return result.rows.map(queuedOut);
}

export function isTurnTaken(error: unknown): boolean {
  if (!(error instanceof HttpError) || error.statusCode !== 409) return false;
  const code = error.responseBody && typeof error.responseBody === "object"
    ? (error.responseBody as { code?: unknown }).code
    : undefined;
  return code === "conversation_turn_in_progress" || code === "room_agent_turn_in_progress" || code === "discussion_wave_in_progress";
}

export function queuedOut(row: QueuedRow): QueuedRoomMessage {
  return {
    id: row.id,
    room_id: row.room_id,
    session_id: row.session_id,
    user_id: row.user_id,
    content: row.content,
    discussion_id: (row.request_json as QueuedSendRequest | null)?.discussion_id ?? null,
    status: row.status,
    released_message_id: row.released_message_id,
    failure_reason: row.failure_reason,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

/** Take back a message that has not been posted yet, or dismiss one that failed. Only its sender may. */
export async function withdrawQueuedRoomMessage(db: Queryable, identity: RoomIdentity, roomId: string, sessionId: string, queuedId: string): Promise<QueuedRoomMessage> {
  return withQueryableTransaction(db, async (client) => {
    const room = await new PgRoomRepository(client).getVisibleRoom(identity.spaceId, identity.userId, roomId, false);
    if (!room) throw new HttpError(404, "Room not found in this space");
    const result = await client.query<QueuedRow>(
      `UPDATE room_queued_messages SET status = 'withdrawn', updated_at = now()
        WHERE space_id = $1 AND room_id = $2 AND session_id = $3 AND id = $4
          AND user_id = $5 AND status IN ('queued', 'failed')
        RETURNING ${COLUMNS}`,
      [identity.spaceId, roomId, sessionId, queuedId, identity.userId],
    );
    if (!result.rows[0]) throw new HttpError(404, "No waiting or failed message of yours with that id in this conversation");
    return queuedOut(result.rows[0]);
  });
}
