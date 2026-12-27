import { randomUUID } from "node:crypto";
import { MessageMetadataSchema, type ConversationInputPart, type MessageMetadata, type MessageOut } from "@rainver/protocol";
import type { Queryable } from "../routeUtils/common.js";
import { ROOT_BRANCH_PATH } from "./messagePath.js";
import { messageToOut, type MessageRow } from "./messageProjection.js";

export interface AddMessageInput {
  role: string;
  content: string;
  /** Normalized by ConversationInputService in the same transaction. */
  input_parts?: ConversationInputPart[];
  metadata?: MessageMetadata | null;
  /**
   * Overrides the wall clock. Every ordering in the system is
   * `(created_at, id)` and `created_at` is millisecond precision, so two
   * messages written in one transaction can collide and fall back to a random
   * UUID. A caller writing several in sequence — references and then the
   * message that carried them — stamps them explicitly so the order it
   * intends is the order that is stored.
   */
  created_at?: string;
  /** The Run this message belongs to, when the caller already knows it. */
  run_id?: string | null;
}

/**
 * Takes the conversation's append lock, in a statement of its own.
 *
 * The lock has to be a separate statement, not a CTE inside the insert.
 * Under READ COMMITTED a statement's snapshot is taken before it starts
 * waiting on a lock, so an insert that locks and reads the head in one
 * statement reads the head as it was *before* it waited — the other
 * writer's message is invisible and the new row lands on a position that is
 * already taken.
 *
 * This only holds the lock when the caller gave us a client inside their
 * transaction; on a pool each statement is its own transaction and the lock
 * is released as this one ends. That split is deliberate, because the two
 * cases need opposite things:
 *
 * - **Inside a transaction** a collision is unrecoverable — the failed
 *   statement poisons the transaction, so every retry returns 25P02 and the
 *   caller's whole unit of work is lost. The lock has to prevent it.
 * - **On a pool** this lock does nothing: each statement is its own
 *   transaction, so it is released before the insert runs. Nothing is
 *   poisoned there either, so `uq_messages_branch_position` plus
 *   `withBranchPositionRetry` handle the collision. The extra round trip
 *   buys nothing on that path. It stays because the method cannot tell
 *   which kind of client it has.
 */
export async function lockConversationForAppend(
  db: Queryable,spaceId: string, sessionId: string): Promise<boolean> {
  const locked = await db.query(
    `SELECT 1 FROM sessions WHERE id = $1 AND space_id = $2 FOR UPDATE`,
    [sessionId, spaceId],
  );
  return (locked.rowCount ?? 0) > 0;
}

export async function insertAttributedMessage(
  db: Queryable,
  spaceId: string,
  userId: string,
  sessionId: string,
  input: AddMessageInput,
  storedUserId: string | null = userId,
  personalRequestId?: string,
  personalInputFingerprint?: string,
  senderAgentId: string | null = null,
): Promise<MessageOut> {
  const now = input.created_at ?? new Date().toISOString();
  // The append lock is taken first, in its own statement, so this insert's
  // snapshot includes the message a concurrent writer may just have
  // committed — see `lockConversationForAppend`.
  await lockConversationForAppend(db, spaceId, sessionId);
  // Atomic: insert the message and touch the session's updated_at in one
  // statement (data-modifying CTEs run to completion regardless of the final
  // SELECT).
  const result = await withBranchPositionRetry(() => db.query<MessageRow>(
    `WITH locked AS (
       SELECT session_row.id, session_row.head_message_id
         FROM sessions session_row
        WHERE session_row.id = $3 AND session_row.space_id = $2
          AND (session_row.room_id IS NULL OR session_row.status = 'active')
        FOR UPDATE
     ), inserted AS (
       INSERT INTO messages
         (id, space_id, session_id, user_id, sender_agent_id, role, content, metadata_json,
          parent_message_id, run_id, path_depth, branch_path, created_at)
       SELECT $1, $2, $3, $4, $11, $5, $6, $7::jsonb,
              locked.head_message_id, $9,
              COALESCE((SELECT head.path_depth + 1 FROM messages head
                         WHERE head.id = locked.head_message_id
                           AND head.space_id = $2 AND head.session_id = $3), 0),
              COALESCE((SELECT head.branch_path FROM messages head
                         WHERE head.id = locked.head_message_id
                           AND head.space_id = $2 AND head.session_id = $3), $10),
              $8
         FROM locked
       RETURNING id, space_id, session_id, user_id, sender_agent_id, role, content, metadata_json, parent_message_id, run_id, discussion_id, created_at
     ), touched AS (
       UPDATE sessions
          SET updated_at = $8,
              head_message_id = (SELECT id FROM inserted)
        WHERE id = $3 AND space_id = $2 AND EXISTS (SELECT 1 FROM inserted)
       RETURNING 1
     )
     SELECT * FROM inserted`,
    [
      randomUUID(),
      spaceId,
      sessionId,
      storedUserId,
      input.role,
      input.content,
      personalRequestId ? JSON.stringify({ ...input.metadata, personal_request_id: personalRequestId, personal_input_fingerprint: personalInputFingerprint }) : messageMetadataParam(input.metadata),
      now,
      input.run_id ?? null,
      ROOT_BRANCH_PATH,
      senderAgentId,
    ],
  ));
  const inserted = result.rows[0];
  if (!inserted) {
    throw new Error(`Session '${sessionId}' is unavailable for an append`);
  }
  return messageToOut(inserted);
}

/** Postgres unique-violation. */
const UNIQUE_VIOLATION = "23505";

/**
 * Retries a message append that lost a race for its position on the branch.
 *
 * Two concurrent appends to one conversation each derive their depth from the
 * session head. The session-row lock serializes them, but under READ COMMITTED
 * the waiting statement's snapshot was taken before the lock was granted, so
 * it still computes the depth the other writer just used.
 * `uq_messages_branch_position` rejects that second row; a fresh attempt runs
 * a new statement, takes a new snapshot, and sees the committed head.
 *
 * The wait between attempts is what makes the bound sufficient rather than
 * merely generous. Retrying immediately puts every loser back on the same
 * lock the winner is about to release, so they wake together and collide
 * again — with N contenders that burns roughly N attempts. Jittered backoff
 * spreads them out, so the attempt count bounds genuine contention instead of
 * a thundering herd of the losers' own making.
 */
export async function withBranchPositionRetry<T>(attempt: () => Promise<T>): Promise<T> {
  const maxAttempts = 8;
  const baseDelayMs = 4;
  for (let tries = 1; ; tries += 1) {
    try {
      return await attempt();
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const constraint = (error as { constraint?: unknown } | null)?.constraint;
      if (
        tries >= maxAttempts
        || code !== UNIQUE_VIOLATION
        || constraint !== "uq_messages_branch_position"
      ) {
        throw error;
      }
      const ceiling = baseDelayMs * 2 ** (tries - 1);
      await new Promise((resolve) => setTimeout(resolve, Math.random() * ceiling));
    }
  }
}

/**
 * Serializes message metadata for the column, rejecting a shape the readers
 * cannot make sense of. Validation happens here rather than at the routes
 * because every metadata key on a message is server-authored — the HTTP
 * surface accepts only `content` — so the shapes worth guarding are the ones
 * this repository's own callers assemble.
 */
export function messageMetadataParam(value: MessageMetadata | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(MessageMetadataSchema.parse(value));
}
