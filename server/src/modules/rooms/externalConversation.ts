import { WECHAT_MODEL_UNAVAILABLE } from "../runs/wechatReplyStatus.js";
import { isRoomReplyBaseline, readRunContextTaint } from "../runs/contextTaint.js";
import type { Queryable } from "../routeUtils/common.js";
import { isHardTerminalRunStatus, isTerminalRunStatus } from "../runs/orchestrationResults.js";
import { PgRunRepository } from "../runs/repository.js";
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { enqueueRoomMessage } from "./messageQueueStore.js";
import { lockRoomConversationQueue } from "./messageQueueState.js";
import { PgRoomRepository } from "./repository.js";

interface Candidate {
  session_id: string;
  space_id: string;
  room_id: string;
  space_name: string;
  room_title: string;
  project_title: string;
  project_id: string;
  conversation_title: string | null;
}

type ConversationOption = Omit<Candidate, "space_id" | "room_id">;

const CANDIDATES = `
  SELECT session.id AS session_id, session.space_id, room.id AS room_id, space.name AS space_name,
         project.id AS project_id, project.name AS project_title, room.title AS room_title, session.title AS conversation_title
    FROM sessions session
    JOIN rooms room ON room.id=session.room_id AND room.space_id=session.space_id
    JOIN projects project ON project.id=room.project_id AND project.space_id=room.space_id
    JOIN spaces space ON space.id=session.space_id
    JOIN space_memberships membership ON membership.space_id=space.id
     AND membership.user_id=$1 AND membership.status='active'
    JOIN users person ON person.id=membership.user_id AND person.status='active'
    JOIN room_user_members member ON member.room_id=room.id AND member.space_id=room.space_id
     AND member.user_id=person.id AND member.status='active'
   WHERE session.status='active' AND room.status='active'
     AND project.status='active' AND project.deleted_at IS NULL`;

async function admitted(db: Queryable, userId: string, candidate: Candidate): Promise<boolean> {
  const rooms = new PgRoomRepository(db);
  const { space_id, room_id, session_id } = candidate;
  if (!await rooms.getVisibleRoom(space_id, userId, room_id)
    || !await rooms.getConversation(space_id, room_id, session_id, userId)) return false;
  return (await new PgConversationExecutionContextRepository(db).getContext(space_id, session_id))?.state === "initialized";
}

export async function listExternalConversations(db: Queryable, userId: string, projectIds: string[] | null = null, recentFirst = false): Promise<ConversationOption[]> {
  const rows = (await db.query<Candidate>(
    CANDIDATES + " AND ($2::varchar[] IS NULL OR project.id=ANY($2)) ORDER BY CASE WHEN $3::boolean THEN session.updated_at END DESC, space.name, room.title, session.title, session.id",
    [userId, projectIds, recentFirst],
  )).rows;
  const visible: ConversationOption[] = [];
  for (const row of rows) {
    if (await admitted(db, userId, row)) {
      const { session_id, space_name, project_id, project_title, room_title, conversation_title } = row;
      visible.push({ session_id, space_name, project_id, project_title, room_title, conversation_title });
    }
  }
  return visible;
}

export async function externalConversation(db: Queryable, userId: string, sessionId: string, lock = false): Promise<Candidate | null> {
  const row = (await db.query<Candidate>(
    CANDIDATES + " AND session.id=$2"
      + (lock ? " FOR SHARE OF project,space,membership,person,room,member,session" : ""),
    [userId, sessionId],
  )).rows[0];
  return row && await admitted(db, userId, row) ? row : null;
}

export async function enqueueExternalConversationText(db: Queryable, userId: string, target: Candidate, content: string) {
  await lockRoomConversationQueue(db, target.space_id, target.session_id);
  return enqueueRoomMessage(db, {
    spaceId: target.space_id, roomId: target.room_id, sessionId: target.session_id, userId, content,
    request: { routing_mode: "direct", recipient_segments: null, focus_refs: null, backends: [], external_input: true },
  });
}

export async function readExternalConversationReply(db: Queryable, userId: string, target: Candidate, queuedId: string) {
  const { space_id, room_id, session_id } = target;
  const queued = (await db.query<{ status: string; released_message_id: string | null }>(
    `SELECT status,released_message_id FROM room_queued_messages
      WHERE space_id=$1 AND room_id=$2 AND session_id=$3 AND user_id=$4 AND id=$5
        AND request_json->'external_input'='true'::jsonb`,
    [space_id, room_id, session_id, userId, queuedId],
  )).rows[0];
  if (queued?.status === "failed") {
    return { status: "ready", text: `Rainver\n\n${WECHAT_MODEL_UNAVAILABLE}` } as const;
  }
  if (queued?.status === "queued") return { status: "waiting" } as const;
  if (queued?.status !== "released" || !queued.released_message_id) return { status: "skipped" } as const;

  const sessions = new PgSessionRepository(db);
  const input = await sessions.roomMessageById(space_id, userId, room_id, session_id, queued.released_message_id);
  const runIds = input?.metadata_json?.run_ids;
  // An unaddressed direct send starts the Room manager's turn. A changed
  // dispatch shape must never make the bridge pick an arbitrary reply.
  if (input?.role !== "user" || input.user_id !== userId || !Array.isArray(runIds)
    || runIds.length !== 1 || typeof runIds[0] !== "string") return { status: "skipped" } as const;
  const runs = new PgRunRepository(db);
  const run = await runs.getVisibleRun(space_id, userId, runIds[0]);
  if (!run || run.session_id !== session_id || run.run_group_id !== input.metadata_json?.task_group_id
    || await runs.ownRunBodyLevel(run, userId) !== "full") return { status: "skipped" } as const;

  const mayPublishReply = run.status === "succeeded" || run.status === "degraded";
  if (isHardTerminalRunStatus(run.status) && !mayPublishReply) {
    return { status: "ready", text: `Rainver\n\n${WECHAT_MODEL_UNAVAILABLE}` } as const;
  }

  const completed = (await db.query<{ assistant_id: string | null; status: string }>(
    `SELECT metadata_json->>'assistant_message_id' AS assistant_id, status
       FROM run_events WHERE space_id=$1 AND run_id=$2 AND event_type='chat_completed'
         AND metadata_json->>'session_id'=$3 AND metadata_json->>'user_message_id'=$4
       ORDER BY event_index DESC LIMIT 1`,
    [space_id, run.id, session_id, input.id],
  )).rows[0];
  if (completed?.status === "failed") {
    return { status: "ready", text: `Rainver\n\n${WECHAT_MODEL_UNAVAILABLE}` } as const;
  }
  if (!completed) {
    // Finalization can lag either status. The bridge owns the reply deadline.
    return !mayPublishReply && isTerminalRunStatus(run.status)
      ? { status: "skipped" } as const
      : { status: "waiting" } as const;
  }
  if (completed.status !== "succeeded" || !completed.assistant_id
    || run.visibility !== "selected_users") return { status: "skipped" } as const;
  const reply = await sessions.roomMessageById(space_id, userId, room_id, session_id, completed.assistant_id);
  if (reply?.role !== "assistant" || reply.run_id !== run.id || reply.sender_agent_id !== run.agent_id
    || !run.agent_name || !reply.content.trim()) return { status: "skipped" } as const;
  if (!isRoomReplyBaseline(await readRunContextTaint(db, space_id, run.id, { forShare: true }))) {
    return { status: "ready", text: "Rainver\n\n请在 Rainver 查看回复。" } as const;
  }
  return {
    status: "ready",
    message_id: reply.id,
    text: `${run.agent_name} · ${target.conversation_title || `未命名对话（${target.room_title}）`}\n\n${reply.content}`,
  } as const;
}
