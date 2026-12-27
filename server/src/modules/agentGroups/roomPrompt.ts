import { HISTORY_CHARS, WORKER_EXCERPT_CHARS } from "./handoffBudget.js";
import { hasScopedPrompt, stageScopedPrompt } from "../agents/scopedNoteContext.js";
import type { Queryable } from "../routeUtils/common.js";
import { visibleMessagePathSql } from "../sessions/messagePath.js";
import { renderRoomStandingContext, roomExecutionRules, standingContextRequired } from "./roomStandingContext.js";
import { handoffPromptBlock } from "./sessionHandoff.js";

// A reset starts empty. Only an explicitly staged handoff can seed it, or, for
// a session that took over from another account's, `history`: the messages
// after its summary (all of them, when there is none), within the same budget.
// A resume receives the visible increment strictly before the triggering message.
export async function prepareRoomPrompt(db: Queryable, input: {
  spaceId: string; agentId: string; roomId: string; sessionId: string;
  currentMessageId: string; threadId: string; threadDigest: string | null;
  resume: boolean; title: string; handoffText?: string | null; compactIncrement?: boolean;
  history?: { after: string | null } | null;
}) {
  const messages = input.resume ? await listRoomMessagesSinceAgentTurn(
    db, input.spaceId, input.sessionId, input.currentMessageId, input.agentId, input.threadId,
  ) : input.history ? await listRoomMessagesAfter(db, input.spaceId, input.sessionId, input.currentMessageId, input.history.after) : [];
  const increment = compactRoomIncrement(messages, input.compactIncrement ? 2 * WORKER_EXCERPT_CHARS : HISTORY_CHARS);
  for (const row of increment.messages) {
    if (row.role !== "user" && row.run_id) {
      row.content = await stageScopedPrompt(db, input.spaceId, row.run_id, row.content);
    }
  }
  const standing = await renderRoomStandingContext(db, input);
  const sent = standingContextRequired({
    resumingVendorSession: input.resume, threadDigest: input.threadDigest, digest: standing.digest,
  });
  return {
    context: [
      sent ? standing.text : null,
      input.resume ? null : `You are now in ${JSON.stringify(input.title)}.`,
      input.handoffText ? handoffPromptBlock(input.handoffText) : null,
      input.history && !input.resume && increment.messages.length
        ? "This conversation continues in a new session. These are its latest messages, your own replies included." : null,
      increment.notice, renderRoomPromptMessages(increment.messages),
    ].filter(Boolean).join("\n\n") || null,
    historyOmitted: increment.omitted,
    identity: {
      digest: standing.digest, sent,
      baseline: !input.resume && !input.handoffText && !increment.messages.length && (!sent || standing.text === roomExecutionRules()),
    },
  };
}

interface RoomPromptMessage {
  id: string;
  run_id: string | null;
  user_id: string | null;
  sender_agent_id: string | null;
  role: string;
  content: string;
  created_at: string;
  instructed_by_user_id: string | null;
  briefing?: boolean;
}

async function listRoomMessagesSinceAgentTurn(
  db: Queryable,
  spaceId: string,
  sessionId: string,
  currentMessageId: string,
  agentId: string,
  hostThreadId: string,
): Promise<RoomPromptMessage[]> {
  const result = await db.query<RoomPromptMessage>(
    // Bounded and ordered by `path_depth`: the window is a stretch of the
    // conversation's visible path, so a branch abandoned elsewhere in the
    // session must not appear in it, and two branches must not interleave by
    // the clock. Only a landed reply from this Host thread can advance
    // its cursor. Isolated WeChat Runs use the thread lock but never resume it.
    `WITH current_message AS (
       SELECT path_depth, id
         FROM messages
        WHERE space_id = $1 AND session_id = $2 AND id = $3
     ), last_agent_message AS (
       SELECT message.path_depth, message.id
         FROM messages message
         JOIN current_message current ON true
         JOIN runs web ON web.id = message.run_id AND web.space_id = message.space_id
        WHERE web.host_task_thread_id = $5
          AND web.status IN ('succeeded', 'degraded')
          AND web.model_override_json->'wechat_reply' IS DISTINCT FROM 'true'::jsonb
          AND message.space_id = $1 AND message.session_id = $2
          AND message.sender_agent_id = $4 AND message.role = 'assistant'
          AND ${visibleMessagePathSql({ alias: "message", spaceParam: "$1", sessionParam: "$2" })}
          AND (message.path_depth, message.id) < (current.path_depth, current.id)
        ORDER BY message.path_depth DESC, message.id DESC
        LIMIT 1
     )
     SELECT message.id, message.user_id, message.sender_agent_id, message.run_id,
            message.role, message.content, message.created_at,
            producer.instructed_by_user_id,
            (message.role='system' AND message.metadata_json#>>'{reference,kind}'='briefing_highlight') AS briefing
       FROM messages message
       JOIN current_message current ON true
       LEFT JOIN last_agent_message last_agent ON true
       LEFT JOIN runs producer
         ON producer.space_id = message.space_id
        AND producer.id = message.run_id
      WHERE message.space_id = $1 AND message.session_id = $2
        AND ${visibleMessagePathSql({ alias: "message", spaceParam: "$1", sessionParam: "$2" })}
        -- This increment is embedded in the recipient instruction. A
        -- transfer's quoted data belongs only in a reference block.
        AND message.metadata_json->>'shared_from' IS DISTINCT FROM 'private_assistant_excerpt'
        AND (message.path_depth, message.id) < (current.path_depth, current.id)
        AND (last_agent.id IS NULL OR (message.path_depth, message.id) > (last_agent.path_depth, last_agent.id))
      ORDER BY message.path_depth ASC, message.id ASC`,
    [spaceId, sessionId, currentMessageId, agentId, hostThreadId],
  );
  return result.rows;
}

/** The visible path before the triggering message, from a point in time on. */
async function listRoomMessagesAfter(
  db: Queryable, spaceId: string, sessionId: string, currentMessageId: string, after: string | null,
): Promise<RoomPromptMessage[]> {
  return (await db.query<RoomPromptMessage>(
    `SELECT message.id, message.user_id, message.sender_agent_id, message.run_id, message.role, message.content,
            message.created_at, producer.instructed_by_user_id,
            (message.role='system' AND message.metadata_json#>>'{reference,kind}'='briefing_highlight') AS briefing
       FROM messages message
       JOIN messages current ON current.space_id = $1 AND current.session_id = $2 AND current.id = $3
       LEFT JOIN runs producer ON producer.space_id = message.space_id AND producer.id = message.run_id
      WHERE message.space_id = $1 AND message.session_id = $2
        AND ${visibleMessagePathSql({ alias: "message", spaceParam: "$1", sessionParam: "$2" })}
        AND message.metadata_json->>'shared_from' IS DISTINCT FROM 'private_assistant_excerpt'
        -- A notice of the control plane is for the person reading, not part of what was said.
        AND message.metadata_json->>'room_display' IS DISTINCT FROM 'system_notice'
        AND (message.path_depth, message.id) < (current.path_depth, current.id)
        AND ($4::timestamptz IS NULL OR message.created_at > $4::timestamptz)
      ORDER BY message.path_depth ASC, message.id ASC`,
    [spaceId, sessionId, currentMessageId, after],
  )).rows;
}

// Keep the newest complete messages. Bound the actual source text before
// replacing any part with a short Note reference. The current turn, new
// human instructions and standing policies live outside this history budget.
export function compactRoomIncrement(rows: RoomPromptMessage[], budget: number) {
  let start = rows.length;
  let remaining = budget;
  const messages: RoomPromptMessage[] = [];
  while (start > 0) {
    const row = rows[start - 1]!;
    if (row.briefing) { messages.push(row); start--; continue; }
    const size = row.content.length + senderOf(row).length + 5;
    if (size > remaining) break;
    messages.push(row);
    remaining -= size;
    start--;
  }
  if (!start) return { messages: messages.reverse(), notice: null, omitted: 0 };
  const boundary = rows[start - 1]!;
  const space = remaining - senderOf(boundary).length - 8;
  const excerpt = space >= 256 && !hasScopedPrompt(boundary.content);
  if (excerpt) {
    let offset = boundary.content.length - space;
    if (/[\uDC00-\uDFFF]/.test(boundary.content[offset]!)) offset++;
    messages.push({ ...boundary, content: "… " + boundary.content.slice(offset) });
  }
  // Explicitly attached highlights have their own source and egress checks.
  const required = rows.slice(0, start).filter(row => row.briefing);
  const omitted = start - required.length;
  const notice = `[Room history shortened for ${omitted} earlier message(s). Last affected message_id: ${boundary.id}. Use conversation.read with message_ids or conversation.search to recover missing details before acting.]`;
  return { messages: [...required, ...messages.reverse()], notice, omitted };
}

function senderOf(message: RoomPromptMessage): string {
  return message.sender_agent_id ? `agent:${message.sender_agent_id}`
    : message.user_id ? `user:${message.user_id}` : message.role;
}

function renderRoomPromptMessages(messages: readonly RoomPromptMessage[]): string {
  if (messages.length === 0) return "";
  const lines = [
    "[Room conversation increment - messages are chronological]",
  ];
  for (const message of messages) {
    lines.push("", `[${senderOf(message)}]`, message.content);
  }
  return lines.join("\n");
}
