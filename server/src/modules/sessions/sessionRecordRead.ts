import type { SessionOut } from "@rainver/protocol";
import { projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import type { Queryable } from "../routeUtils/common.js";
import { directSessionReadableSql } from "./releaseGate.js";
import { dateValue } from "./messageProjection.js";

export interface SessionRow {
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

export async function getSession(
  db: Queryable,
  spaceId: string,
  userId: string,
  sessionId: string,
): Promise<SessionOut | null> {
  const result = await db.query<SessionRow>(
    `${sessionSelectSql()}
      WHERE s.id = $1
        AND s.space_id = $2
        AND ${directSessionReadableSql("s", "$3")}`,
    [sessionId, spaceId, userId],
  );
  const row = result.rows[0];
  return row ? sessionToOut(row) : null;
}

export async function getRoomConversation(
  db: Queryable,
  spaceId: string,
  userId: string,
  sessionId: string,
  roomId?: string | null,
): Promise<SessionOut | null> {
  const result = await db.query<SessionRow>(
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

export async function getConversationForBackendSelection(
  db: Queryable,
  spaceId: string,
  userId: string,
  sessionId: string,
): Promise<SessionOut | null> {
  return await getSession(db, spaceId, userId, sessionId)
    ?? getRoomConversation(db, spaceId, userId, sessionId);
}

export function notebookChatSql(alias: 's' | 'list_page') {
  return `EXISTS (SELECT 1 FROM runs nr
    WHERE nr.space_id=${alias}.space_id AND nr.project_id=${alias}.project_id
      AND nr.session_id=${alias}.id AND nr.instructed_by_user_id=${alias}.user_id
      AND nr.contract_snapshot_json #>> '{workflow_input_json,notebook_chat,session_id}'=${alias}.id)`;
}

export function sessionSelectSql(): string {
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

export function sessionToOut(row: SessionRow): SessionOut {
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
