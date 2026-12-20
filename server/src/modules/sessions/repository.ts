import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import { insertProposalRow } from "../proposals/reviewPackets.js";
import {
  MessageMetadataSchema,
  type InternalMessageMetadata,
  type MessageMetadata,
  type SystemNoticeMessageMetadata,
  type MessageOut,
  type SessionOut,
  type SessionPage,
  type ConversationInputPart,
  ConversationMessageInputPartSchema,
} from "@rainver/protocol";
import { projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { sensitiveConversationReads } from "../runs/contextTaint.js";
import { ROOT_BRANCH_PATH, visibleRoomTranscriptSql } from "./messagePath.js";
import { listPageOf, listPageSql, type ListPageRow } from "../routeUtils/common.js";
import { directSessionReadableSql } from "./releaseGate.js";
import {
  actionPreviewsForViewerChecked,
  loadChatActionPreviewsByRunIds,
} from "../agents/projectChatActionPreviews.js";

interface CreateSessionInput {
  projectFolderId?: string | null;
  projectId?:string|null;
  title?: string | null;
  metadata?: Record<string, unknown> | null;
}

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

export interface QueryResult<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<QueryResult<Row>>;
}

interface SessionRow {
  notebook_chat?: boolean;
  id: string;
  space_id: string;
  user_id: string | null;
  project_folder_id: string | null;
  project_id:string|null;
  room_id: string | null;
  title: string | null;
  status: string;
  created_at: unknown;
  updated_at: unknown;
}

interface MessageRow {
  id: string;
  session_id: string;
  space_id: string;
  user_id: string | null;
  sender_agent_id: string | null;
  role: string;
  content: string;
  metadata_json: unknown;
  parent_message_id: string | null;
  run_id: string | null;
  discussion_id?: string | null;
  created_at: unknown;
  input_parts?: unknown;
}


/**
 * Server repository for the public `sessions` command surface. A session/message is
 * only visible to its owning user inside its own space, and only
 * `status = 'active'` non-Room sessions are listed. Room conversations have
 * their own explicit methods so public Session commands cannot bypass Room
 * dispatch or authorization.
 *
 * Owns list/get/create sessions plus list/add messages.
 * Session `reflect` creates proposal-first memory candidates in the server.
 */
/** How much of a direct chat a reflection proposal carries, from its newest message back. */
const REFLECTION_TRANSCRIPT_CHARS = 12_000;

export interface NamedRoomMessage {
  id: string;
  role: string;
  content: string;
  created_at: string;
  metadata_json: Record<string, unknown> | null;
  run_error_code: string | null;
}

export class PgSessionRepository {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): PgSessionRepository {
    if (!config.databaseUrl) {
      throw new Error("Session repository requires SERVER_DATABASE_URL");
    }
    return new PgSessionRepository(getDbPool(config.databaseUrl));
  }

  async listSessions(
    spaceId: string,
    userId: string,
    limit: number,
    offset: number,
  ): Promise<SessionPage> {
    // Total, version and page from one statement: one snapshot of one list.
    // A direct conversation's Agent, so a directory can open it in its own chat:
    // the recorded Agent, else its bound backend, else its latest Agent reply.
    // Each is an indexed per-row lookup bounded by the page, never a client fan-out.
    const listed = listPageOf((await this.db.query<ListPageRow<SessionRow & { direct_agent_id: string | null }>>(
      listPageSql({
        list: `SELECT s.id, s.space_id, s.user_id, s.project_folder_id, s.project_id,
                      s.room_id, s.title, s.status, s.created_at, s.updated_at, s.agent_id
                 FROM sessions s
                WHERE s.space_id = $1
                  AND ${directSessionReadableSql("s", "$2")}`,
        order: "updated_at DESC, id DESC",
        versionKeys: ["id", "updated_at"],
        limit: "$3",
        offset: "$4",
        pageColumns: `${notebookChatSql("list_page")} AS notebook_chat, COALESCE(
                list_page.agent_id,
                (SELECT b.agent_id FROM session_conversation_backends b
                  WHERE b.space_id = list_page.space_id AND b.session_id = list_page.id
                  ORDER BY b.updated_at DESC, b.id DESC LIMIT 1),
                (SELECT COALESCE(m.sender_agent_id, r.agent_id) FROM messages m
                   LEFT JOIN runs r ON r.id = m.run_id AND r.space_id = m.space_id
                  WHERE m.space_id = list_page.space_id AND m.session_id = list_page.id
                    AND m.role = 'assistant'
                    AND COALESCE(m.sender_agent_id, r.agent_id) IS NOT NULL
                  ORDER BY m.created_at DESC, m.id DESC LIMIT 1)
              ) AS direct_agent_id`,
      }),
      [spaceId, userId, limit, offset],
    )).rows);
    return {
      items: listed.rows.map(row => ({ ...sessionToOut(row), agent_id: row.notebook_chat ? null : row.direct_agent_id })),
      total: listed.total,
      limit,
      offset,
      list_version: listed.list_version,
    };
  }

  async findOwnHistory(userId: string, title: string, limit: number) {
    return (await this.db.query<{ id: string; space_id: string; room_id: string | null }>(
      `SELECT s.id, s.space_id, s.room_id
         FROM sessions s
         JOIN space_memberships sm ON sm.space_id=s.space_id AND sm.user_id=$1 AND sm.status='active'
         JOIN users u ON u.id=sm.user_id AND u.status='active'
        WHERE s.status='active' AND s.metadata_json->'private_participant' IS DISTINCT FROM 'true'::jsonb
          AND s.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
          AND ($2 = '' OR strpos(lower(s.title), lower($2)) > 0)
          AND (s.project_id IS NULL OR ${projectReadAccessSql("s.space_id", "s.project_id", "$1")})
          AND (
            (s.room_id IS NULL AND s.user_id=$1)
            OR (
              EXISTS (SELECT 1 FROM rooms r JOIN room_user_members rm
                ON rm.room_id=r.id AND rm.space_id=r.space_id AND rm.user_id=$1 AND rm.status='active'
                WHERE r.id=s.room_id AND r.space_id=s.space_id AND r.project_id=s.project_id AND r.status='active')
              AND ${roomConversationAudienceSql("s.space_id", "s.id", "$1")}
            )
          )
        ORDER BY (lower(s.title)=lower($2)) DESC,s.updated_at DESC,s.id
        LIMIT $3`, [userId, title, limit],
    )).rows;
  }

  async getSession(
    spaceId: string,
    userId: string,
    sessionId: string,
  ): Promise<SessionOut | null> {
    const result = await this.db.query<SessionRow>(
      `${sessionSelectSql()}
        WHERE s.id = $1
          AND s.space_id = $2
          AND ${directSessionReadableSql("s", "$3")}`,
      [sessionId, spaceId, userId],
    );
    const row = result.rows[0];
    return row ? sessionToOut(row) : null;
  }

  async privateParticipantSession(spaceId: string, userId: string, sessionId: string) {
    const row = (await this.db.query<SessionRow>(
      `${sessionSelectSql()} WHERE s.id=$1 AND s.space_id=$2 AND s.user_id=$3 AND s.status='active'
         AND s.metadata_json->'private_participant'='true'::jsonb AND s.room_id IS NULL
         AND s.project_id IS NULL AND s.project_folder_id IS NULL`, [sessionId,spaceId,userId])).rows[0];
    return row ? sessionToOut(row) : null;
  }

  async addPrivateParticipantInput(spaceId: string, userId: string, sessionId: string, content: string) {
    if (!await this.privateParticipantSession(spaceId,userId,sessionId)) return null;
    return this.insertAttributedMessage(spaceId,userId,sessionId,{role:"user",content});
  }

  async listPrivateAssistantThreads(spaceId: string, userId: string) {
    return (await this.db.query<import("@rainver/protocol").PersonalAssistantThread>(
      `SELECT s.id AS session_id, s.created_at, st.source_id,
          s.metadata_json->'assistant_web_only' IS DISTINCT FROM 'true'::jsonb AS "primary",
          CASE WHEN p.id IS NOT NULL THEN json_build_object('id',p.id,'space_id',p.space_id,'name',p.name) END AS project,
          (EXISTS (SELECT 1 FROM personal_conversation_sends waiting
             WHERE waiting.session_id=s.id AND waiting.space_id=s.space_id AND waiting.status='queued')
           OR s.id IN (
             SELECT COALESCE(sent.session_id,r.session_id) FROM runs r
               LEFT JOIN personal_conversation_sends sent ON sent.run_id=r.id
                 AND sent.target_id=r.session_id AND sent.space_id=r.space_id
              WHERE r.space_id=$1 AND r.owner_user_id=$2 AND r.visibility='private'
                AND r.project_id IS NULL AND r.session_id IS NOT NULL
                AND r.status IN ('queued','running','cancelling','waiting_for_dependency','waiting_for_review'))) AS busy
        FROM sessions s LEFT JOIN private_thread_state st ON st.session_id=s.id
        LEFT JOIN projects p ON p.id=st.project_id AND p.status='active'
          AND EXISTS (SELECT 1 FROM space_memberships m WHERE m.space_id=p.space_id AND m.user_id=$2 AND m.status='active')
          AND ${projectReadAccessSql("p.space_id","p.id","$2")}
        WHERE s.space_id=$1 AND s.user_id=$2 AND s.status='active'
          AND s.project_id IS NULL AND s.room_id IS NULL AND s.project_folder_id IS NULL
          AND s.metadata_json->'wechat_personal'='true'::jsonb
        ORDER BY s.created_at DESC,s.id DESC`, [spaceId, userId],
    )).rows;
  }

  // With no explicit target only the deployed primary Session is eligible.
  async getWechatPersonalSession(spaceId: string, userId: string, sessionId?: string): Promise<SessionOut | null> {
    const result = await this.db.query<SessionRow>(
      `${sessionSelectSql()}
        WHERE s.space_id=$1 AND s.user_id=$2 AND s.status='active'
          AND s.project_id IS NULL AND s.room_id IS NULL AND s.project_folder_id IS NULL
          AND s.metadata_json->'wechat_personal'='true'::jsonb
          AND (CASE WHEN $3::varchar IS NULL THEN s.metadata_json->'assistant_web_only' IS DISTINCT FROM 'true'::jsonb
                    ELSE s.id=$3 END)
        ORDER BY s.created_at,s.id LIMIT 1`,
      [spaceId, userId, sessionId ?? null],
    );
    return result.rows[0] ? sessionToOut(result.rows[0]) : null;
  }

  async getRoomConversation(
    spaceId: string,
    userId: string,
    sessionId: string,
    roomId?: string | null,
  ): Promise<SessionOut | null> {
    const result = await this.db.query<SessionRow>(
      `${sessionSelectSql()}
        JOIN rooms room
          ON room.id = s.room_id
         AND room.space_id = s.space_id
         AND room.project_id = s.project_id
         AND room.status = 'active'
        JOIN room_user_members room_member
          ON room_member.room_id = room.id
         AND room_member.space_id = room.space_id
         AND room_member.user_id = $3
         AND room_member.status = 'active'
        WHERE s.id = $1
          AND s.space_id = $2
          AND s.room_id IS NOT NULL
          AND ($4::varchar IS NULL OR s.room_id = $4)
          AND ${projectReadAccessSql("s.space_id", "s.project_id", "$3")}
          AND ${roomConversationAudienceSql("s.space_id", "s.id", "$3")}
          AND s.status = 'active'`,
      [sessionId, spaceId, userId, roomId ?? null],
    );
    const row = result.rows[0];
    return row ? sessionToOut(row) : null;
  }

  async getConversationKnowledgeRetrieval(spaceId: string, userId: string, sessionId: string): Promise<Record<string, unknown> | null> {
    if (!await this.getRoomConversation(spaceId, userId, sessionId)) return null;
    const row = (await this.db.query<{ preferences: Record<string, unknown> | null }>(
      "SELECT metadata_json->'knowledge_retrieval' AS preferences FROM sessions WHERE id=$1 AND space_id=$2",
      [sessionId, spaceId],
    )).rows[0];
    return row ? row.preferences ?? {} : null;
  }

  /** A shared Conversation preference; unrelated session metadata is preserved. */
  async setConversationKnowledgeRetrieval(spaceId: string, userId: string, sessionId: string, preferences: Record<string, unknown>): Promise<boolean> {
    const conversation = await this.getRoomConversation(spaceId, userId, sessionId);
    if (!conversation) return false;
    const result = await this.db.query(
      `UPDATE sessions SET metadata_json=jsonb_set(COALESCE(metadata_json,'{}'::jsonb),
        '{knowledge_retrieval}', $4::jsonb), updated_at=now()
       WHERE id=$1 AND space_id=$2 AND room_id=$3 AND status='active'`,
      [sessionId, spaceId, conversation.room_id, JSON.stringify(preferences)],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async getConversationForBackendSelection(
    spaceId: string,
    userId: string,
    sessionId: string,
  ): Promise<SessionOut | null> {
    return await this.getSession(spaceId, userId, sessionId)
      ?? this.getRoomConversation(spaceId, userId, sessionId);
  }

  async listMessages(
    spaceId: string,
    userId: string,
    sessionId: string,
    limit: number,
    offset: number,
    view?: "workspace_integration" | { replyToRun: string },
  ): Promise<MessageOut[] | null> {
    // 404 (null) when the session is not visible to this user in
    // this space, even if message rows exist.
    const session = await this.getSession(spaceId, userId, sessionId);
    if (!session) return null;
    return this.loadMessagePage(spaceId, sessionId, limit, offset, null, view);
  }

  async messageById(
    spaceId: string,
    userId: string,
    sessionId: string,
    messageId: string,
    /** The page filter the message must also pass (`listMessages`' `view`): outside it, none is returned. */
    view?: "workspace_integration" | { replyToRun: string },
  ): Promise<MessageOut | null> {
    const session = await this.getSession(spaceId, userId, sessionId);
    if (!session) return null;
    return (await this.loadMessagePage(spaceId, sessionId, 1, 0, messageId, view))[0] ?? null;
  }

  /**
   * One page of a conversation, as a person may read it.
   *
   * The transcript predicate is applied to every session, not only to a Room's:
   * `room_display = 'internal'` is written by `addRoomInternalInstruction`
   * alone, so it is vacuous for an ordinary session. Do not add a flag that
   * decides whether to apply it. A new caller could pass `false`.
   */
  private async loadMessagePage(
    spaceId: string,
    sessionId: string,
    limit: number,
    offset: number,
    /** One message by id, through this same projection rather than a second one. */
    messageId: string | null = null,
    view?: "personal_assistant" | "workspace_integration" | { replyToRun: string },
    includeParticipants = false,
  ): Promise<MessageOut[]> {
    // Only the owner-facing Web projection merges the exact Runs dispatched
    // by this parent. No participant or model history reader gets this view.
    const merged = view === "personal_assistant" && includeParticipants;
    const order = merged ? "m.created_at" : "m.path_depth";
    const result = await this.db.query<MessageRow>(
      // Newest-first with LIMIT/OFFSET selects the window, then the outer
      // query returns it in transcript order. `path` restricts both to the
      // conversation's visible branch.
      // A notice poll selects from this same window before projecting input parts.
      // Ordering is by conversation depth — `created_at` would order two
      // branches by when each was written rather than by where each sits.
      `SELECT m.id,
                  m.session_id,
                  m.space_id,
                  m.user_id,
                  m.sender_agent_id,
                  m.role,
                  m.content,
                  m.metadata_json,
                  m.parent_message_id,
                  m.run_id,
                  m.discussion_id,
                  COALESCE((
                    SELECT jsonb_agg(
                      CASE WHEN part.kind = 'image' THEN jsonb_build_object(
                        'kind', 'image', 'media_id', part.media_id, 'filename', part.display_name,
                        'media_type', part.media_type, 'byte_size', part.byte_size, 'sha256', part.sha256
                      ) WHEN part.kind = 'skill' THEN jsonb_build_object(
                        'kind', 'skill', 'skill_package_id', part.skill_package_id,
                        'package_hash', part.sha256, 'display_name', part.display_name
                      ) WHEN part.kind = 'input_resource' THEN jsonb_strip_nulls(jsonb_build_object(
                        'kind', 'input_resource', 'id', part.id, 'resource_id', part.resource_id,
                        'source_state', resource.source_state, 'display_name', part.display_name,
                        'media_type', part.media_type, 'byte_size', part.byte_size,
                        'sha256', part.sha256, 'relative_path', resource.relative_path,
                        'captured_at', resource.captured_at,
                        'selection', CASE WHEN resource.selection_start_line IS NULL THEN NULL ELSE jsonb_build_object(
                          'start_line', resource.selection_start_line,
                          'start_column', resource.selection_start_column,
                          'end_line', resource.selection_end_line,
                          'end_column', resource.selection_end_column
                        ) END
                      )) ELSE jsonb_build_object(
                        'kind', 'file_reference', 'project_folder_id', part.project_folder_id,
                        'workspace_location_id', part.workspace_location_id, 'relative_path', part.relative_path,
                        'display_name', part.display_name, 'media_type', part.media_type,
                        'byte_size', part.byte_size, 'sha256', part.sha256
                      ) END ORDER BY part.position
                    ) FROM message_input_parts part
                    LEFT JOIN conversation_input_resources resource
                      ON resource.id = part.resource_id AND resource.space_id = part.space_id
                    WHERE part.space_id = m.space_id AND part.message_id = m.id
                  ), '[]'::jsonb) AS input_parts,
                  m.path_depth,
                  m.created_at
             FROM (
           SELECT m.* FROM messages m
            WHERE (m.session_id = $1 ${merged ? `OR EXISTS (
              SELECT 1 FROM personal_conversation_sends send JOIN sessions child ON child.id=send.target_id
              WHERE send.session_id=$1 AND send.space_id=$2 AND send.target_id=m.session_id AND send.run_id=m.run_id
                AND child.status='active' AND child.space_id=$2 AND child.metadata_json->'private_participant'='true'::jsonb
                AND child.user_id=(SELECT user_id FROM sessions WHERE id=$1) AND child.project_id IS NULL AND child.room_id IS NULL)` : ""})
              AND m.space_id = $2
              AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$2", sessionParam: "m.session_id" })}
              AND ($5::varchar IS NULL OR m.id = $5)
              ${typeof view === "object" ? "AND m.role = 'assistant' AND m.run_id = $7" : ""}
              AND (NOT $6::boolean OR m.role IN ('user','assistant'))
            ORDER BY ${order} DESC, m.path_depth DESC, m.id DESC
            LIMIT $3 OFFSET $4
         ) m
        ${view === "workspace_integration" ? `WHERE m.role = 'system'
          AND m.metadata_json->>'room_display' = 'system_notice'
          AND m.metadata_json->>'execution_event' = 'workspace_integration'` : ""}
        ORDER BY ${order} ASC, m.path_depth ASC, m.id ASC`,
      [sessionId, spaceId, limit, offset, messageId, view === "personal_assistant",
        ...(typeof view === "object" ? [view.replyToRun] : [])],
    );
    return result.rows.map(messageToOut);
  }

  private async projectRoomMessageAuthors(messages: MessageOut[]): Promise<MessageOut[]> {
    const authorIds = [...new Set(messages.flatMap((message) =>
      message.role === "user" && message.user_id ? [message.user_id] : []))];
    if (authorIds.length === 0) return messages;
    const { rows } = await this.db.query<{ id: string; display_name: string }>(
      "SELECT id, display_name FROM users WHERE id = ANY($1::varchar[])",
      [authorIds],
    );
    const names = new Map(rows.map(({ id, display_name }) => [id, display_name.trim()]));
    return messages.map((message) => {
      const name = message.role === "user" && message.user_id ? names.get(message.user_id) : undefined;
      return name ? { ...message, author_display_name: name } : message;
    });
  }

  private async projectRoomMessages(
    spaceId: string,
    userId: string,
    messages: MessageOut[],
  ): Promise<MessageOut[]> {
    const runIds = messages.flatMap((message) =>
      message.role === "assistant" && message.run_id ? [message.run_id] : []);
    const previewsByRun = await loadChatActionPreviewsByRunIds(this.db, spaceId, runIds);
    const visibleByRun = new Map<string, Awaited<ReturnType<typeof actionPreviewsForViewerChecked>>>();
    for (const [runId, previews] of previewsByRun) {
      visibleByRun.set(runId, await actionPreviewsForViewerChecked(this.db, spaceId, previews, userId));
    }
    const attributedMessages = await this.projectRoomMessageAuthors(messages);
    return attributedMessages.map((message) => {
      if (message.role !== "assistant" || !message.run_id) return message;
      const visible = visibleByRun.get(message.run_id) ?? [];
      const metadata = { ...(message.metadata_json ?? {}) } as MessageMetadata;
      // Replace, do not merge. Owner-only previews must not remain on a
      // shared message.
      if (visible.length > 0) metadata.action_previews = visible;
      else delete metadata.action_previews;
      return { ...message, metadata_json: metadata };
    });
  }

  async listRoomMessages(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    limit: number,
    offset: number,
  ): Promise<MessageOut[] | null> {
    const session = await this.getRoomConversation(
      spaceId,
      userId,
      sessionId,
      roomId,
    );
    if (!session) return null;
    const messages = await this.loadMessagePage(spaceId, sessionId, limit, offset);
    return this.projectRoomMessages(spaceId, userId, messages);
  }

  /**
   * One Room message by id, gated and projected exactly as the page is.
   *
   * For a caller that already knows which message it wants. An idempotent
   * replay names a thread's *first* message, which falls out of any
   * recent-page window as soon as the thread grows past it.
   */
  async roomMessageById(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    messageId: string,
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(spaceId, userId, sessionId, roomId);
    if (!session) return null;
    const page = await this.loadMessagePage(spaceId, sessionId, 1, 0, messageId);
    return (await this.projectRoomMessages(spaceId, userId, page))[0] ?? null;
  }

  async roomMessageByRunId(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    runId: string,
  ): Promise<MessageOut | null> {
    const result = await this.db.query<{ id: string }>(
      `SELECT m.id
         FROM messages m
        WHERE m.space_id = $1
          AND m.session_id = $2
          AND m.role = 'user'
          AND (m.metadata_json->'run_ids' ? $3::text OR m.metadata_json->'retry_run_ids' ? $3::text)
          AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$1", sessionParam: "$2" })}
        LIMIT 1`,
      // Only the three this statement names. The Room and viewer are the
      // second read's arguments. Do not bind them here. PostgreSQL cannot
      // type an unreferenced parameter, and every retry fails.
      [spaceId, sessionId, runId],
    );
    const id = result.rows[0]?.id;
    return id ? this.roomMessageById(spaceId, userId, roomId, sessionId, id) : null;
  }

  /**
   * Named messages of one conversation, in transcript order.
   *
   * For a caller that already holds the conversation and has decided the
   * viewer may read it; this only fetches what they named. Internal
   * instructions are excluded, as they are from the transcript: the pick
   * surface must not be wider than what the person can read.
   *
   * `run_error_code` is what the message's unsuccessful Run recorded, so a
   * caller can recognize a notice stored without metadata (`runNotice`).
   */
  async roomMessagesByIds(
    spaceId: string,
    sessionId: string,
    ids: readonly string[],
  ): Promise<NamedRoomMessage[]> {
    const result = await this.db.query<NamedRoomMessage>(
      `SELECT m.id, m.role, m.content, m.created_at, m.metadata_json,
              CASE WHEN run.status NOT IN ('succeeded', 'degraded') THEN run.error_json->>'error_code' END AS run_error_code
         FROM messages m
         LEFT JOIN runs run ON run.space_id = m.space_id AND run.id = m.run_id
        WHERE m.space_id = $1 AND m.session_id = $2 AND m.id = ANY($3::varchar[])
          AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$1", sessionParam: "$2" })}
        ORDER BY m.path_depth ASC, m.id ASC`,
      [spaceId, sessionId, [...ids]],
    );
    return result.rows;
  }

  async listRecentMessagesForContext(
    spaceId: string,
    userId: string,
    sessionId: string,
    limit: number,
  ): Promise<MessageOut[] | null> {
    const session = await this.getSession(spaceId, userId, sessionId);
    if (!session) return null;
    const result = await this.db.query<MessageRow>(
      // The `id` tiebreak makes the newest-N selection and chronological return
      // deterministic on equal timestamps and across concurrent readers.
      `SELECT *
         FROM (
           SELECT m.id,
                  m.session_id,
                  m.space_id,
                  m.user_id,
                  m.sender_agent_id,
                  m.role,
                  m.content,
                  m.metadata_json,
                  m.parent_message_id,
                  m.run_id,
                  m.discussion_id,
                  COALESCE((
                    SELECT jsonb_agg(
                      CASE WHEN part.kind = 'image' THEN jsonb_build_object(
                        'kind', 'image', 'media_id', part.media_id, 'filename', part.display_name,
                        'media_type', part.media_type, 'byte_size', part.byte_size, 'sha256', part.sha256
                      ) WHEN part.kind = 'skill' THEN jsonb_build_object(
                        'kind', 'skill', 'skill_package_id', part.skill_package_id,
                        'package_hash', part.sha256, 'display_name', part.display_name
                      ) WHEN part.kind = 'input_resource' THEN jsonb_strip_nulls(jsonb_build_object(
                        'kind', 'input_resource', 'id', part.id, 'resource_id', part.resource_id,
                        'source_state', resource.source_state, 'display_name', part.display_name,
                        'media_type', part.media_type, 'byte_size', part.byte_size,
                        'sha256', part.sha256, 'relative_path', resource.relative_path,
                        'captured_at', resource.captured_at,
                        'selection', CASE WHEN resource.selection_start_line IS NULL THEN NULL ELSE jsonb_build_object(
                          'start_line', resource.selection_start_line,
                          'start_column', resource.selection_start_column,
                          'end_line', resource.selection_end_line,
                          'end_column', resource.selection_end_column
                        ) END
                      )) ELSE jsonb_build_object(
                        'kind', 'file_reference', 'project_folder_id', part.project_folder_id,
                        'workspace_location_id', part.workspace_location_id, 'relative_path', part.relative_path,
                        'display_name', part.display_name, 'media_type', part.media_type,
                        'byte_size', part.byte_size, 'sha256', part.sha256
                      ) END ORDER BY part.position
                    ) FROM message_input_parts part
                    LEFT JOIN conversation_input_resources resource
                      ON resource.id = part.resource_id AND resource.space_id = part.space_id
                    WHERE part.space_id = m.space_id AND part.message_id = m.id
                  ), '[]'::jsonb) AS input_parts,
                  m.path_depth,
                  m.created_at
             FROM messages m
            WHERE m.session_id = $1
              AND m.space_id = $2
              AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$2", sessionParam: "$1" })}
            ORDER BY m.path_depth DESC, m.id DESC
            LIMIT $3
         ) recent
        ORDER BY recent.path_depth ASC, recent.id ASC`,
      [sessionId, spaceId, clampLimit(limit)],
    );
    return result.rows.map(messageToOut);
  }

  async createSession(
    spaceId: string,
    userId: string,
    input: CreateSessionInput,
  ): Promise<SessionOut> {
    // `sessions` has no server-side defaults for id/status/timestamps, so this
    // supplies them explicitly or the INSERT violates NOT NULL:
    // status='active', agent_id left null, created_at == updated_at.
    const now = new Date().toISOString();
    const result = await this.db.query<SessionRow>(
      `INSERT INTO sessions
         (id, space_id, user_id, project_folder_id, project_id, room_id, title, status, metadata_json, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NULL, $6, 'active', $7::jsonb, $8, $8)
       RETURNING id, space_id, user_id, project_folder_id, project_id, room_id, title, status, created_at, updated_at`,
      [
        randomUUID(),
        spaceId,
        userId,
        input.projectFolderId ?? null,
        input.projectId??null,
        input.title ?? null,
        sessionMetadataParam(input.metadata),
        now,
      ],
    );
    return sessionToOut(result.rows[0]!);
  }

  async createRoomConversation(input: {
    space_id: string;
    room_id: string;
    project_id: string;
    project_folder_id?: string | null;
    title?: string | null;
    metadata?: Record<string, unknown> | null;
  }): Promise<SessionOut> {
    const now = new Date().toISOString();
    const result = await this.db.query<SessionRow>(
      `INSERT INTO sessions (
         id, space_id, user_id, agent_id, project_folder_id, project_id,
         room_id, title, status, metadata_json, created_at, updated_at
       ) VALUES (
         $1, $2, NULL, NULL, $3, $4, $5, $6, 'active', $7::jsonb, $8, $8
       )
       RETURNING id, space_id, user_id, project_folder_id, project_id, room_id,
                 title, status, created_at, updated_at`,
      [
        randomUUID(),
        input.space_id,
        input.project_folder_id ?? null,
        input.project_id,
        input.room_id,
        input.title ?? null,
        sessionMetadataParam(input.metadata),
        now,
      ],
    );
    return sessionToOut(result.rows[0]!);
  }

  async findOpenRoomDraft(input: {
    space_id: string;
    room_id: string;
    /** A draft frozen to an audience without this person is never reused for them. */
    viewer_user_id: string;
  }): Promise<SessionOut | null> {
    const result = await this.db.query<SessionRow>(
      `SELECT s.id, s.space_id, s.user_id, s.project_folder_id, s.project_id,
              s.room_id, s.title, s.status, s.created_at, s.updated_at
         FROM sessions s
        WHERE s.space_id = $1
          AND s.room_id = $2
          AND s.status = 'active'
          AND s.metadata_json->>'execution_setup_started' = 'true'
          AND NOT EXISTS (
            SELECT 1 FROM messages m
             WHERE m.space_id = s.space_id AND m.session_id = s.id
          )
          AND ${roomConversationAudienceSql("s.space_id", "s.id", "$3")}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT 1
        FOR UPDATE`,
      [input.space_id, input.room_id, input.viewer_user_id],
    );
    return result.rows[0] ? sessionToOut(result.rows[0]) : null;
  }

  async latestPersonalAssistantReplyId(spaceId: string, sessionId: string, userId: string): Promise<string | null> {
    const { rows } = await this.db.query<{ id: string }>(
      `SELECT m.id FROM messages m
       WHERE m.space_id=$1 AND m.session_id=$2 AND m.user_id=$3 AND m.role='assistant'
         AND btrim(m.content)<>''
         AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "$1", sessionParam: "$2" })}
       ORDER BY m.path_depth DESC,m.id DESC LIMIT 1`,
      [spaceId, sessionId, userId],
    );
    return rows[0]?.id ?? null;
  }

  async listPersonalAssistantMessages(spaceId: string, userId: string, limit: number, offset: number, sessionId?: string, includeParticipants = false) {
    const session = await this.getWechatPersonalSession(spaceId, userId, sessionId);
    return session ? this.loadMessagePage(spaceId, session.id, limit, offset, null, "personal_assistant", includeParticipants) : [];
  }

  async addWechatPersonalMessage(spaceId: string, userId: string, sessionId: string, content: string, requestId?: string, inputFingerprint?: string): Promise<MessageOut | null> {
    if (!await this.getWechatPersonalSession(spaceId, userId, sessionId)) return null;
    return this.insertAttributedMessage(spaceId, userId, sessionId, { role: "user", content }, userId, requestId, inputFingerprint);
  }

  async addMessage(
    spaceId: string,
    userId: string,
    sessionId: string,
    input: AddMessageInput,
  ): Promise<MessageOut | null> {
    // Only the owning user in the owning space may append; a missing/invisible
    // session is 404 (null), not an error.
    const session = await this.getSession(spaceId, userId, sessionId);
    if (!session) return null;
    return this.insertAttributedMessage(spaceId, userId, sessionId, input);
  }

  async attachRunToUserMessage(input: {
    space_id: string;
    user_id: string;
    session_id: string;
    message_id: string;
    run_id: string;
  }): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE messages
          SET run_id = $5
        WHERE id = $4
          AND space_id = $1
          AND session_id = $3
          AND user_id = $2
          AND role = 'user'`,
      [
        input.space_id,
        input.user_id,
        input.session_id,
        input.message_id,
        input.run_id,
      ],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async appendRetryRunToUserMessage(input: {
    space_id: string;
    user_id: string;
    session_id: string;
    message_id: string;
    run_id: string;
  }): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE messages
          SET metadata_json = jsonb_set(
            COALESCE(metadata_json, '{}'::jsonb),
            '{retry_run_ids}',
            COALESCE(metadata_json->'retry_run_ids', '[]'::jsonb) || jsonb_build_array($5::text),
            true
          )
        WHERE id = $4
          AND space_id = $1
          AND session_id = $3
          AND user_id = $2
          AND role = 'user'
          AND NOT (COALESCE(metadata_json->'retry_run_ids', '[]'::jsonb) ? $5::text)`,
      [input.space_id, input.user_id, input.session_id, input.message_id, input.run_id],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Retires the failed reply and its Run controls after a Room retry without
   * deleting either record. The visible transcript and summaries use
   * `visibleRoomTranscriptSql`; prompt tails reuse its non-superseded clause,
   * so the error leaves active conversation reads while remaining queryable
   * as Run audit evidence.
   */
  async markRoomRetrySuperseded(input: {
    space_id: string;
    session_id: string;
    user_message_id: string;
    superseded_run_ids: string[];
    replacement_run_ids: string[];
  }): Promise<void> {
    await this.db.query(
      `UPDATE messages
          SET metadata_json = COALESCE(metadata_json, '{}'::jsonb)
            || jsonb_build_object('retry_superseded_run_ids', to_jsonb($4::text[]))
        WHERE id = $3
          AND space_id = $1
          AND session_id = $2
          AND role = 'user'`,
      [input.space_id, input.session_id, input.user_message_id, input.superseded_run_ids],
    );
    await this.db.query(
      `UPDATE messages
          SET metadata_json = COALESCE(metadata_json, '{}'::jsonb)
            || jsonb_build_object(
                 'retry_superseded', true,
                 'retry_replacement_run_ids', to_jsonb($4::text[])
               )
        WHERE space_id = $1
          AND session_id = $2
          AND role = 'assistant'
          AND run_id = ANY($3::varchar[])`,
      [input.space_id, input.session_id, input.superseded_run_ids, input.replacement_run_ids],
    );
  }

  async addRoomUserMessage(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    input: Omit<AddMessageInput, "role">,
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(
      spaceId,
      userId,
      sessionId,
      roomId,
    );
    if (!session) return null;
    const message = await this.insertAttributedMessage(spaceId, userId, sessionId, {
      ...input,
      role: "user",
    });
    return (await this.projectRoomMessageAuthors([message]))[0]!;
  }

  async addRoomInternalInstruction(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    input: Omit<AddMessageInput, "role" | "metadata"> & {
      metadata?: Omit<InternalMessageMetadata, "room_display"> | null;
    },
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(
      spaceId,
      userId,
      sessionId,
      roomId,
    );
    if (!session) return null;
    return this.insertAttributedMessage(spaceId, userId, sessionId, {
      ...input,
      role: "system",
      metadata: {
        ...(input.metadata ?? {}),
        room_display: "internal",
        continuation: true,
        continuation_requested_by_user_id: userId,
      },
    }, null);
  }

  /** A visible Room system notice, distinct from hidden execution instructions. */
  async addRoomSystemNotice(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    input: Omit<AddMessageInput, "role" | "metadata"> & {
      metadata?: Omit<SystemNoticeMessageMetadata, "room_display"> | null;
    },
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(spaceId, userId, sessionId, roomId);
    if (!session) return null;
    return this.insertAttributedMessage(spaceId, userId, sessionId, {
      ...input,
      role: "system",
      metadata: {
        ...(input.metadata ?? {}),
        room_display: "system_notice",
      },
    }, null);
  }

  /**
   * A system notice the Room itself posts — a discussion that ended, an Agent
   * that could not be set working — attributed to nobody. Scoped to the
   * conversation rather than to a reader, so it is written even when the
   * person the discussion ran for has since left the Room: the notice is how
   * the remaining members learn what happened.
   */
  async addRoomConversationNotice(
    spaceId: string,
    sessionId: string,
    input: Omit<AddMessageInput, "role" | "metadata"> & {
      metadata?: Omit<SystemNoticeMessageMetadata, "room_display"> | null;
    },
  ): Promise<MessageOut | null> {
    const session = await this.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE space_id = $1 AND id = $2 AND room_id IS NOT NULL AND status = 'active'`,
      [spaceId, sessionId],
    );
    if (!session.rows[0]) return null;
    return this.insertAttributedMessage(spaceId, "", sessionId, {
      ...input,
      role: "system",
      metadata: { ...(input.metadata ?? {}), room_display: "system_notice" },
    }, null);
  }

  /**
   * A durable, visible execution-context event for either a direct or Room
   * Conversation. The visibility check deliberately reuses the same
   * conversation projection as the read routes, and the event key makes a
   * retried initialization/access mutation idempotent.
   */
  async addExecutionSystemEvent(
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
    const session = await this.getConversationForBackendSelection(spaceId, userId, sessionId);
    if (!session) return null;
    const existing = await this.db.query<MessageRow>(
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
    return this.insertAttributedMessage(spaceId, userId, sessionId, {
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

  /** Locate a previously committed execution mutation by its client-stable key. */
  async findExecutionSystemEvent(
    spaceId: string,
    userId: string,
    sessionId: string,
    eventKey: string,
  ): Promise<{ attachment_id: string; effective_after_run_id: string | null } | null> {
    const session = await this.getConversationForBackendSelection(spaceId, userId, sessionId);
    if (!session) return null;
    const result = await this.db.query<{ metadata_json: unknown }>(
      `SELECT metadata_json
         FROM messages
        WHERE space_id = $1 AND session_id = $2 AND role = 'system'
          AND metadata_json->>'room_display' = 'system_notice'
          AND metadata_json->>'execution_event' LIKE 'execution_attachment_%'
          AND metadata_json->>'execution_event_key' = $3
        ORDER BY created_at ASC, id ASC
        LIMIT 1`,
      [spaceId, sessionId, eventKey],
    );
    const metadata = result.rows[0]?.metadata_json;
    if (!metadata || typeof metadata !== "object") return null;
    const details = (metadata as Record<string, unknown>).execution_details;
    if (!details || typeof details !== "object") return null;
    const attachmentId = (details as Record<string, unknown>).attachment_id;
    const effectiveAfterRunId = (details as Record<string, unknown>).effective_after_run_id;
    if (typeof attachmentId !== "string") return null;
    return {
      attachment_id: attachmentId,
      effective_after_run_id: typeof effectiveAfterRunId === "string" ? effectiveAfterRunId : null,
    };
  }

  /**
   * Content copied in from elsewhere, as a message in this conversation.
   *
   * System role, like an internal instruction: it is execution context and
   * transcript, but it is not somebody speaking. That distinction is load
   * bearing — the checkpoint extractor derives `confirmed` from `role='user'`
   * alone, so a reference can never be read as the person having agreed to
   * what it contains.
   *
   * `user_id` is stored so the transcript can say who attached it; the
   * provenance block says where it came from and how far to trust it.
   */
  async addRoomReference(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    input: { content: string; provenance: Record<string, unknown>; created_at?: string },
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(spaceId, userId, sessionId, roomId);
    if (!session) return null;
    return this.insertAttributedMessage(spaceId, userId, sessionId, {
      content: input.content,
      role: "system",
      created_at: input.created_at,
      metadata: {
        room_display: "reference",
        reference: input.provenance,
      },
    });
  }

  async findRoomProposalContinuation(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    proposalId: string,
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(spaceId, userId, sessionId, roomId);
    if (!session) return null;
    const result = await this.db.query<MessageRow>(
      `SELECT id, session_id, space_id, user_id, sender_agent_id, role,
              content, metadata_json, parent_message_id, run_id, discussion_id, created_at
         FROM messages
        WHERE space_id = $1 AND session_id = $2 AND role = 'system'
          AND metadata_json->>'room_display' = 'internal'
          AND metadata_json->>'continuation_proposal_id' = $3
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [spaceId, sessionId, proposalId],
    );
    return result.rows[0] ? messageToOut(result.rows[0]) : null;
  }

  /** The event-triggered sibling of `findRoomProposalContinuation`. Dedupes a
   * domain-completion continuation by (event kind, event key) instead of a
   * Proposal id. */
  async findRoomEventContinuation(
    spaceId: string,
    userId: string,
    roomId: string,
    sessionId: string,
    eventKind: string,
    eventKey: string,
  ): Promise<MessageOut | null> {
    const session = await this.getRoomConversation(spaceId, userId, sessionId, roomId);
    if (!session) return null;
    const result = await this.db.query<MessageRow>(
      `SELECT id, session_id, space_id, user_id, sender_agent_id, role,
              content, metadata_json, parent_message_id, run_id, discussion_id, created_at
         FROM messages
        WHERE space_id = $1 AND session_id = $2 AND role = 'system'
          AND metadata_json->>'room_display' = 'internal'
          AND metadata_json->>'continuation_event_kind' = $3
          AND metadata_json->>'continuation_event_key' = $4
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      [spaceId, sessionId, eventKind, eventKey],
    );
    return result.rows[0] ? messageToOut(result.rows[0]) : null;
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
  private async lockConversationForAppend(spaceId: string, sessionId: string): Promise<boolean> {
    const locked = await this.db.query(
      `SELECT 1 FROM sessions WHERE id = $1 AND space_id = $2 FOR UPDATE`,
      [sessionId, spaceId],
    );
    return (locked.rowCount ?? 0) > 0;
  }

  private async insertAttributedMessage(
    spaceId: string,
    userId: string,
    sessionId: string,
    input: AddMessageInput,
    storedUserId: string | null = userId,
    personalRequestId?: string,
    personalInputFingerprint?: string,
  ): Promise<MessageOut> {
    const now = input.created_at ?? new Date().toISOString();
    // The append lock is taken first, in its own statement, so this insert's
    // snapshot includes the message a concurrent writer may just have
    // committed — see `lockConversationForAppend`.
    await this.lockConversationForAppend(spaceId, sessionId);
    // Atomic: insert the message and touch the session's updated_at in one
    // statement (data-modifying CTEs run to completion regardless of the final
    // SELECT).
    const result = await withBranchPositionRetry(() => this.db.query<MessageRow>(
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
         SELECT $1, $2, $3, $4, NULL, $5, $6, $7::jsonb,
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
      ],
    ));
    const inserted = result.rows[0];
    if (!inserted) {
      throw new Error(`Session '${sessionId}' is unavailable for an append`);
    }
    return messageToOut(inserted);
  }

  async addAssistantMessageForRun(
    spaceId: string,
    userId: string,
    sessionId: string,
    runId: string,
    input: Omit<AddMessageInput, "role">,
    options?: { wechatPersonal: boolean },
  ): Promise<MessageOut | null> {
    const session = options?.wechatPersonal
      ? await this.getWechatPersonalSession(spaceId, userId, sessionId)
      : await this.getSession(spaceId, userId, sessionId)
        ?? ((await this.db.query("SELECT 1 FROM personal_conversation_sends WHERE space_id=$1 AND target_id=$2 AND run_id=$3",
          [spaceId,sessionId,runId])).rowCount && await this.privateParticipantSession(spaceId,userId,sessionId));
    if (!session) return null;
    const now = new Date().toISOString();
    await this.lockConversationForAppend(spaceId, sessionId);
    const inserted = await withBranchPositionRetry(() => this.db.query<MessageRow>(
      // `uq_messages_assistant_run` makes the reply for one Run unique, so a
      // retried finalization inserts nothing and falls through to the read
      // below. The session lock keeps the parent and the new head consistent
      // for the insert that does win.
      // See `insertAttributedMessage` on why the head's depth and branch are
      // read in a subquery of the insert rather than joined inside `locked`.
      `WITH locked AS (
         SELECT session_row.id, session_row.head_message_id
           FROM sessions session_row
          WHERE session_row.id = $3 AND session_row.space_id = $2
          FOR UPDATE
       ), inserted AS (
         INSERT INTO messages
           (id, space_id, session_id, user_id, sender_agent_id, role, content, metadata_json,
            parent_message_id, run_id, path_depth, branch_path, created_at)
         SELECT $1, $2, $3, $4, NULL, 'assistant', $5, $6::jsonb,
                locked.head_message_id, $8,
                COALESCE((SELECT head.path_depth + 1 FROM messages head
                           WHERE head.id = locked.head_message_id
                             AND head.space_id = $2 AND head.session_id = $3), 0),
                COALESCE((SELECT head.branch_path FROM messages head
                           WHERE head.id = locked.head_message_id
                             AND head.space_id = $2 AND head.session_id = $3), $9),
                $7
           FROM locked
         -- Targeted, not a bare DO NOTHING: an untargeted clause absorbs
         -- *every* unique violation on the table, including a
         -- uq_messages_branch_position collision, which would then look
         -- like "this Run's reply is already written" and drop the message
         -- instead of reaching the retry. The target names the partial
         -- idempotency index, so only that conflict is the no-op.
         ON CONFLICT (space_id, run_id) WHERE role = 'assistant' AND run_id IS NOT NULL
         DO NOTHING
         RETURNING id, space_id, session_id, user_id, sender_agent_id, role, content, metadata_json, parent_message_id, run_id, discussion_id, created_at
       ), touched AS (
         UPDATE sessions
            SET updated_at = $7,
                head_message_id = (SELECT id FROM inserted)
          WHERE id = $3
            AND space_id = $2
            AND EXISTS (SELECT 1 FROM inserted)
         RETURNING 1
       )
       SELECT * FROM inserted`,
      [
        randomUUID(),
        spaceId,
        sessionId,
        userId,
        input.content,
        messageMetadataParam(input.metadata),
        now,
        runId,
        ROOT_BRANCH_PATH,
      ],
    ));
    const created = inserted.rows[0];
    if (created) return messageToOut(created);

    const existing = await this.db.query<MessageRow>(
      `SELECT id, space_id, session_id, user_id, sender_agent_id, role, content,
              metadata_json, parent_message_id, run_id, discussion_id, created_at
         FROM messages
        WHERE space_id = $1
          AND session_id = $2
          AND role = 'assistant'
          AND run_id = $3
        LIMIT 1`,
      [spaceId, sessionId, runId],
    );
    return existing.rows[0] ? messageToOut(existing.rows[0]) : null;
  }

  async addRoomAgentMessageForRun(input: {
    space_id: string;
    session_id: string;
    sender_agent_id: string;
    run_id: string;
    content: string;
    metadata?: MessageMetadata | null;
    reviewPause?: { updatedAt?: string };
  }): Promise<MessageOut | null> {
    const now = new Date().toISOString();
    await this.lockConversationForAppend(input.space_id, input.session_id);
    const inserted = await withBranchPositionRetry(() => this.db.query<MessageRow>(
      // Insert-or-update on the Run: a Room turn is written once when it
      // finishes and rewritten if the Run finalizes again. The update keeps
      // the row's existing position on the path — only the head-advancing
      // insert moves it.
      `WITH authorized AS (
         SELECT session.id AS session_id,
                task.room_id
           FROM runs run_row
           JOIN agent_run_groups task
             ON task.id = run_row.run_group_id
            AND task.space_id = run_row.space_id
            AND task.session_id = run_row.session_id
            AND task.project_id = run_row.project_id
           JOIN sessions session
             ON session.id = task.session_id
            AND session.space_id = task.space_id
            AND session.room_id = task.room_id
            AND session.project_id = task.project_id
            AND session.status = 'active'
          WHERE run_row.id = $8
            AND run_row.space_id = $2
            AND run_row.session_id = $3
            AND run_row.agent_id = $4
            AND (NOT $10::boolean OR (run_row.status = 'waiting_for_review'
              AND ($11::timestamptz IS NULL OR date_trunc('milliseconds', run_row.updated_at) = $11::timestamptz)))
       ), locked AS (
         SELECT session_row.id, session_row.head_message_id
           FROM sessions session_row
           JOIN authorized ON authorized.session_id = session_row.id
          WHERE session_row.space_id = $2
          FOR UPDATE OF session_row
       ), inserted AS (
         INSERT INTO messages (
           id, space_id, session_id, user_id, sender_agent_id, role, content,
           metadata_json, parent_message_id, run_id, path_depth, branch_path, created_at
         )
         SELECT $1, $2, authorized.session_id, NULL, $4, 'assistant', $5,
                jsonb_build_object('room_id', authorized.room_id)
                  || $6::jsonb,
                locked.head_message_id, $8,
                COALESCE((SELECT head.path_depth + 1 FROM messages head
                           WHERE head.id = locked.head_message_id
                             AND head.space_id = $2
                             AND head.session_id = authorized.session_id), 0),
                COALESCE((SELECT head.branch_path FROM messages head
                           WHERE head.id = locked.head_message_id
                             AND head.space_id = $2
                             AND head.session_id = authorized.session_id), $9),
                $7
           FROM authorized JOIN locked ON locked.id = authorized.session_id
         -- Targeted, not a bare DO NOTHING: an untargeted clause absorbs
         -- *every* unique violation on the table, including a
         -- uq_messages_branch_position collision, which would then look
         -- like "this Run's reply is already written" and drop the message
         -- instead of reaching the retry. The target names the partial
         -- idempotency index, so only that conflict is the no-op.
         ON CONFLICT (space_id, run_id) WHERE role = 'assistant' AND run_id IS NOT NULL
         DO NOTHING
         RETURNING id, space_id, session_id, user_id, sender_agent_id, role,
                   content, metadata_json, parent_message_id, run_id, discussion_id, created_at
       ), updated AS (
         UPDATE messages message
            SET content = $5,
                metadata_json = jsonb_build_object('room_id', authorized.room_id)
                  || $6::jsonb
           FROM authorized
          WHERE NOT EXISTS (SELECT 1 FROM inserted)
            AND message.space_id = $2
            AND message.session_id = authorized.session_id
            AND message.role = 'assistant'
            AND message.sender_agent_id = $4
            AND message.run_id = $8
            AND (NOT $10::boolean OR message.metadata_json->>'status' = 'waiting_for_review')
         RETURNING message.id, message.space_id, message.session_id,
                   message.user_id, message.sender_agent_id, message.role,
                   message.content, message.metadata_json,
                   message.parent_message_id, message.run_id, message.discussion_id, message.created_at
       ), touched AS (
         UPDATE sessions
            SET updated_at = $7,
                head_message_id = COALESCE(
                  (SELECT id FROM inserted),
                  sessions.head_message_id
                )
          WHERE id = $3
            AND space_id = $2
            AND (
              EXISTS (SELECT 1 FROM inserted)
              OR EXISTS (SELECT 1 FROM updated)
            )
         RETURNING 1
       )
       SELECT * FROM inserted
       UNION ALL
       SELECT * FROM updated`,
      [
        randomUUID(),
        input.space_id,
        input.session_id,
        input.sender_agent_id,
        input.content,
        messageMetadataParam(input.metadata),
        now,
        input.run_id,
        ROOT_BRANCH_PATH,
        input.reviewPause !== undefined,
        input.reviewPause?.updatedAt ?? null,
      ],
    ));
    const created = inserted.rows[0];
    if (created) return messageToOut(created);
    const existing = await this.db.query<MessageRow>(
      `SELECT id, space_id, session_id, user_id, sender_agent_id, role,
              content, metadata_json, parent_message_id, run_id, discussion_id, created_at
         FROM messages
        WHERE space_id = $1
          AND session_id = $2
          AND role = 'assistant'
          AND run_id = $3
        LIMIT 1`,
      [input.space_id, input.session_id, input.run_id],
    );
    return existing.rows[0] ? messageToOut(existing.rows[0]) : null;
  }

  async reflectSession(
    spaceId: string,
    userId: string,
    sessionId: string,
  ): Promise<{ session_id: string; proposals_created: number } | null> {
    const session = await this.getSession(spaceId, userId, sessionId);
    if (!session) return null;
    // A conversation holding data an Agent read from a private source (ADR 0030/0032, e.g. the
    // person's mail) is not turned into a memory: Memory has readers and a lifetime of its own.
    // Nor is one whose reads cannot all be determined.
    const held = await sensitiveConversationReads(this.db, spaceId, sessionId);
    if (held.reads.length || !held.complete) return { session_id: sessionId, proposals_created: 0 };
    const messages = await this.listMessages(spaceId, userId, sessionId, 200, 0);
    if (!messages) return null;
    const recent = messages
      .filter((message) => message.content.trim().length > 0)
      .slice(-40);
    if (recent.length === 0) return { session_id: sessionId, proposals_created: 0 };

    // The newest messages are the reflection's substance, so the budget is
    // spent from the end of the conversation backwards, and the provenance
    // names exactly the messages whose text made it into the proposal.
    const lines = recent.map((message) => `${message.role}: ${message.content.trim()}`);
    let first = recent.length - 1;
    let length = lines[first]!.length;
    while (first > 0 && length + 2 + lines[first - 1]!.length <= REFLECTION_TRANSCRIPT_CHARS) {
      first -= 1;
      length += 2 + lines[first]!.length;
    }
    const usable = recent.slice(first);
    const transcript = lines.slice(first).join("\n\n").slice(0, REFLECTION_TRANSCRIPT_CHARS);
    const title = session.title
      ? `Session reflection: ${session.title}`.slice(0, 512)
      : "Session reflection";
    await insertProposalRow(this.db, {
      spaceId,
      proposalType: "memory_create",
      title,
      payload: {
        operation: "create",
        proposed_content: transcript,
        memory_type: "experience",
        target_scope: "user",
        target_namespace: "session.reflect",
        target_visibility: "private",
        owner_user_id: userId,
        subject_user_id: userId,
        source_session_id: sessionId,
        source_message_ids: usable.map((message) => message.id),
        provenance_entries: [
          {
            source_type: "session",
            source_id: sessionId,
            source_trust: "user_confirmed",
            evidence_json: { message_count: usable.length },
          },
        ],
      },
      projectFolderId: session.project_folder_id,
      projectId: session.project_id,
      rationale: "Session reflection requested by the user.",
      createdByUserId: userId,
      // The payload is the person's own direct-chat transcript, so the review
      // row is as private as the memory it proposes.
      visibility: "private",
      riskLevel: "low",
    });
    return { session_id: sessionId, proposals_created: 1 };
  }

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
async function withBranchPositionRetry<T>(attempt: () => Promise<T>): Promise<T> {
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
function messageMetadataParam(value: MessageMetadata | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return JSON.stringify(MessageMetadataSchema.parse(value));
}

/**
 * Session metadata is open-ended. Callers stamp their own bookkeeping on a
 * conversation (`execution_setup_started`, for one) and no reader depends on
 * a closed set.
 */
function sessionMetadataParam(value: Record<string, unknown> | null | undefined): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value);
}

function notebookChatSql(alias: 's' | 'list_page') {
  return `EXISTS (SELECT 1 FROM runs nr
    WHERE nr.space_id=${alias}.space_id AND nr.project_id=${alias}.project_id
      AND nr.session_id=${alias}.id AND nr.instructed_by_user_id=${alias}.user_id
      AND nr.contract_snapshot_json #>> '{workflow_input_json,notebook_chat,session_id}'=${alias}.id)`;
}

function sessionSelectSql(): string {
  return `SELECT s.id, ${notebookChatSql("s")} AS notebook_chat,
                 s.space_id,
                 s.user_id,
                 s.project_folder_id,
                 s.project_id,
                 s.room_id,
                 s.title,
                 s.status,
                 s.created_at,
                 s.updated_at
            FROM sessions s`;
}

function sessionToOut(row: SessionRow): SessionOut {
  return {
    ...(row.notebook_chat ? { notebook_chat: true as const } : {}),
    id: row.id,
    space_id: row.space_id,
    user_id: row.user_id,
    project_folder_id: row.project_folder_id,
    project_id:row.project_id,
    room_id: row.room_id,
    title: row.title,
    status: row.status,
    created_at: dateValue(row.created_at) ?? new Date(0).toISOString(),
    updated_at: dateValue(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function messageToOut(row: MessageRow): MessageOut {
  return {
    id: row.id,
    session_id: row.session_id,
    space_id: row.space_id,
    user_id: row.user_id,
    sender_agent_id: row.sender_agent_id,
    role: row.role,
    content: row.content,
    metadata_json: readableMessageMetadata(recordOrNull(row.metadata_json)),
    parent_message_id: row.parent_message_id,
    run_id: row.run_id,
    discussion_id: row.discussion_id ?? null,
    // Each attachment is independently usable when reading older messages.
    input_parts: Array.isArray(row.input_parts) ? row.input_parts.flatMap((part: unknown) => {
      const parsed = ConversationMessageInputPartSchema.safeParse(part);
      return parsed.success ? [parsed.data] : [];
    }) : [],
    created_at: dateValue(row.created_at) ?? new Date(0).toISOString(),
  };
}

/**
 * The inheritance record a copy keeps for the server (`runs/contextTaint.ts` reads it from the column): whose private
 * data, which personal Memory grants and plugin reads its source conversation held, and that conversation's Project.
 * It names people and grants the copy's readers were never shown, so no message read returns it — the copy's own
 * text and its source link are what they see.
 */
const SERVER_ONLY_INHERITANCE_KEYS = ["sensitive_reads", "sensitive_reads_version", "source_facts", "source_facts_version", "source_project_id"] as const;

function withoutInheritance(record: Record<string, unknown>): Record<string, unknown> {
  if (!SERVER_ONLY_INHERITANCE_KEYS.some((key) => key in record)) return record;
  const readable = { ...record };
  for (const key of SERVER_ONLY_INHERITANCE_KEYS) delete readable[key];
  return readable;
}

/** Stored message metadata as every message read returns it: shared Gmail text and Room references without their inheritance record. */
function readableMessageMetadata(metadata: Record<string, unknown> | null): Record<string, unknown> | null {
  if (!metadata) return metadata;
  const readable = withoutInheritance(metadata), reference = metadata.reference;
  return reference && typeof reference === "object" && !Array.isArray(reference)
    ? { ...readable, reference: withoutInheritance(reference as Record<string, unknown>) }
    : readable;
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function clampLimit(limit: number): number {
  const n = Math.floor(limit);
  return n > 0 ? n : 1;
}

function dateValue(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}
