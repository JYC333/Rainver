import type { Pool } from "pg";
import { recordViews } from "../../src/modules/agentAttention/readStateService.js";
import { readAttentionSnapshot, readConversationStatuses } from "../../src/modules/agentAttention/snapshot.js";
import { loadRunTurn } from "../../src/modules/runs/turnReadModel.js";
import { PgSessionRepository } from "../../src/modules/sessions/repository.js";

interface Conversation {
  space: string;
  session: string;
  viewer: string;
}

/** What the lists say of one conversation, beside the viewer's own numbers over every work. */
export async function conversationMarks(pool: Pool, { space, session, viewer }: Conversation) {
  const { unread_count, page, signals } = await readAttentionSnapshot(pool, viewer);
  const { items: [status] } = await readConversationStatuses(pool, viewer, [{ space_id: space, session_id: session }]);
  return { activity: status?.activity ?? null, unread: status?.unread ?? false, for_me: unread_count, rows: page.items.length, notices: signals.size };
}

/**
 * Opens a conversation the way its page does and reports what that shows: its
 * visible messages, and the result of each turn they name that ended without a
 * reply (a Room shows all of those, a direct chat the newest failed one of each
 * message). It never asks what is unread, so whatever still is afterwards is
 * something opening the conversation cannot clear. Returns how much it read.
 */
export async function openConversation(pool: Pool, { space, session, viewer }: Conversation): Promise<number> {
  const sessions = new PgSessionRepository(pool);
  const room = (await pool.query<{ room_id: string | null }>("SELECT room_id FROM sessions WHERE id=$1", [session])).rows[0]?.room_id;
  const messages = await (room ? sessions.listRoomMessages(space, viewer, room, session, 200, 0) : sessions.listMessages(space, viewer, session, 200, 0)) ?? [];
  const named = (value: unknown) => Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  const replied = new Set(messages.flatMap(message => message.role === "assistant" && message.run_id ? [message.run_id] : []));
  const shown = new Set(messages.flatMap(({ role, run_id, metadata_json }) => {
    const first = run_id ? [run_id] : [], retries = named(metadata_json?.retry_run_ids);
    return room ? [...first, ...named(metadata_json?.run_ids), ...retries] : role === "user" ? [...first, ...retries].slice(-1) : [];
  }).filter(id => !replied.has(id)));
  const results = [];
  for (const run_id of shown) {
    const turn = await loadRunTurn(pool, { spaceId: space, runId: run_id, viewerUserId: viewer });
    if (turn?.result_version && (room || turn.state === "failed")) results.push({ run_id, ...turn.result_version });
  }
  if (!messages.length && !results.length) return 0;
  return (await recordViews(pool, viewer, { space_id: space, session_id: session, message_ids: messages.map(message => message.id), run_results: results })).read_count;
}
