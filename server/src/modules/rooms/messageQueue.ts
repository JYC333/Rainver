import type { ServerConfig } from "../../config.js";
import { isTransientDatabaseError } from "../../db/postgresErrors.js";
import { HttpError, type Queryable } from "../routeUtils/common.js";
import { isConversationTurnInProgressError } from "../sessions/conversationRuntimeSessionRepository.js";
import { externalConversation } from "./externalConversation.js";
import { RoomService } from "./service.js";
import { type QueuedRow, type QueuedSendRequest, COLUMNS, isTurnTaken } from "./messageQueueStore.js";

export class RoomMessageQueue {
  constructor(
    private readonly config: ServerConfig,
    private readonly pool: Queryable,
  ) {}

  /**
   * Post the oldest waiting message now that the conversation's turn is
   * free. The caller holds `lockRoomConversationQueue`. The saved request
   * determines whether it joins the exact discussion or stays ordinary.
   * A turn still taken
   * leaves it waiting; a message that cannot be posted for any other reason
   * is marked failed with the reason and the next one is tried, so it never
   * blocks the ones behind it.
   */
  async releaseNext(
    client: Queryable,
    spaceId: string,
    sessionId: string,
  ): Promise<"released" | "busy" | "empty"> {
    for (;;) {
      const next = (await client.query<QueuedRow>(
        `SELECT ${COLUMNS} FROM room_queued_messages
          WHERE space_id = $1 AND session_id = $2 AND status = 'queued'
          ORDER BY created_at, id
          LIMIT 1
          FOR UPDATE`,
        [spaceId, sessionId],
      )).rows[0];
      if (!next) return "empty";
      await client.query("SAVEPOINT release_queued_message");
      try {
        const posted = await this.post(client, next);
        await client.query("RELEASE SAVEPOINT release_queued_message");
        await client.query(
          `UPDATE room_queued_messages SET status = 'released', released_message_id = $2, updated_at = now() WHERE id = $1`,
          [next.id, posted],
        );
        return "released";
      } catch (error) {
        await client.query("ROLLBACK TO SAVEPOINT release_queued_message");
        await client.query("RELEASE SAVEPOINT release_queued_message");
        if (isTurnTaken(error) || isTransientDatabaseError(error)) return "busy";
        // What the sender is shown: a refusal's own words, never an internal error's.
        await client.query(
          `UPDATE room_queued_messages SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`,
          [next.id, error instanceof HttpError ? error.message : "The message could not be posted."],
        );
      }
    }
  }

  private async post(client: Queryable, queued: QueuedRow): Promise<string> {
    const request = queued.request_json as QueuedSendRequest;
    if (request.external_input) {
      const actor = await client.query(
        `SELECT 1 FROM rooms room
           JOIN projects project ON project.id=room.project_id AND project.space_id=room.space_id
           JOIN space_memberships membership ON membership.space_id=room.space_id
           JOIN users person ON person.id=membership.user_id
          WHERE room.id=$3 AND room.space_id=$2 AND person.id=$1 AND person.status='active'
            AND membership.status='active' AND project.status='active' AND project.deleted_at IS NULL
          FOR SHARE OF project,person,membership`,
        [queued.user_id, queued.space_id, queued.room_id],
      );
      if (!actor.rowCount || !(await externalConversation(client, queued.user_id, queued.session_id))) throw new HttpError(403, "The sender no longer has posting access to this Room");
    }
    const identity = { spaceId: queued.space_id, userId: queued.user_id };
    const service = new RoomService(this.config, this.pool);
    const posted = await service.sendMessageInTransaction(client, identity, queued.room_id, queued.session_id, {
      content: queued.content,
      discussion_id: request.discussion_id ?? null,
      recipient_segments: request.recipient_segments ?? null,
      routing_mode: request.routing_mode ?? "direct",
      coordination_target_agent_ids: request.coordination_target_agent_ids ?? null,
      focus_refs: request.focus_refs ?? null,
      backends: request.backends as never ?? [],
      ...(request.external_input ? { external_input: true as const } : {}),
      ...(!request.external_input && (request.text_origin === "typed" || request.text_origin === "appended")
        ? { text_origin: request.text_origin } : {}),
    });
    return posted.message.id;
  }
}

/** A temporary turn, host-thread or discussion-wave wait; never mark a queued message failed for it. */
export function isRetryableRoomPostError(error: unknown): boolean {
  return isConversationTurnInProgressError(error) || isTurnTaken(error) || isTransientDatabaseError(error);
}
