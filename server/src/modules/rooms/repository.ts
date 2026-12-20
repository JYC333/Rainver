import { probeConversationList } from "./conversationListCache.js";
import { effectiveRoomAgentGrantSql, roomAgentUseSql } from "./agentUsageSql.js";
import { randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import type { RoomConversation, SessionOut } from "@rainver/protocol";
import { RUN_TERMINAL_STATUS_VALUES } from "@rainver/protocol";
import { isStale } from "../hosts/liveness.js";
import { visibleRoomTranscriptSql } from "../sessions/messagePath.js";
import { restorableFromTrashSql, TRASH_RETENTION_INTERVAL_SQL } from "./conversationTrash.js";
import { roomAudienceMemberSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";

/** Any unfinished Agent keeps the conversation in its executing presentation. */
export function conversationHasUnfinishedAgentsSql(session: string, includeReview = true): string {
  return `EXISTS (SELECT 1 FROM runs r WHERE r.space_id = ${session}.space_id
    AND (r.session_id = ${session}.id OR r.run_group_id IN (
      SELECT g.id FROM agent_run_groups g WHERE g.space_id = ${session}.space_id AND g.session_id = ${session}.id))
    AND r.execution_kind = 'agent'
    AND r.status NOT IN (${RUN_TERMINAL_STATUS_VALUES.map(status => `'${status}'`).join(', ')}${includeReview ? '' : ", 'waiting_for_review'"}))`;
}

/** General Room metadata never exposes private runtime/profile choices. */
export function publicRoom(room: RoomRecord): RoomRecord {
  return {...room,conversation_defaults_json:room.conversation_defaults_json?.map(item=>({...item,runtime_profile_id:null,session_config:[]}))};
}

export interface RoomRecord {
  id: string;
  space_id: string;
  project_id: string;
  project_folder_id: string | null;
  created_by_user_id: string;
  title: string;
  status: "active" | "archived";
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  conversation_defaults_json?: import("@rainver/protocol").RoomConversationDefault[];
  roster_revision: number;
  is_mainline: boolean;
  personal_for_user_id: string | null;
}

interface RoomUserMemberRecord {
  id: string;
  space_id: string;
  room_id: string;
  user_id: string;
  role: "owner" | "member";
  status: "active" | "removed";
  created_at: string;
  updated_at: string;
}

export interface RoomAgentMemberRecord {
  id: string;
  space_id: string;
  room_id: string;
  agent_id: string;
  agent_name: string;
  agent_kind: string;
  role: "manager" | "member";
  status: "active" | "removed";
  trigger_policy: "owner_only";
  host_name: string | null;
  workspace_mode: "location" | "managed" | null;
  host_online: boolean;
  host_owner_is_me: boolean;
  private_shared_user_ids: string[];
  created_at: string;
  updated_at: string;
}

const ROOM_COLUMNS = `
  id, space_id, project_id, project_folder_id, created_by_user_id, title, status,
  created_at, updated_at, archived_at
  , conversation_defaults_json, roster_revision::int AS roster_revision, is_mainline, personal_for_user_id
`;
const ROOM_SELECT = `
  room.id, room.space_id, room.project_id, room.project_folder_id,
  room.created_by_user_id, room.title,
  room.status, room.created_at, room.updated_at, room.archived_at,
  room.conversation_defaults_json, room.roster_revision::int AS roster_revision, room.is_mainline,
  room.personal_for_user_id
`;
const ROOM_PROJECT_READABLE = `
  EXISTS (
    SELECT 1
      FROM projects room_project
      JOIN spaces room_project_space
        ON room_project_space.id = room_project.space_id
      LEFT JOIN project_members room_project_member
        ON room_project_member.space_id = room_project.space_id
       AND room_project_member.project_id = room_project.id
       AND room_project_member.user_id = $2
       AND room_project_member.status = 'active'
     WHERE room_project.id = room.project_id
       AND room_project.space_id = room.space_id
       AND room_project.deleted_at IS NULL
       AND (
         room_project_space.type = 'personal'
         OR room_project.owner_user_id = $2
         OR room_project_member.user_id IS NOT NULL
       )
  )
`;

/**
 * A Room's audience, for a query that already has `room` in scope and the
 * viewer in `$2`.
 *
 * The viewer is excluded: "with you, Alice and Bob" is noise on a label the
 * viewer is reading. Shared by the conversation list and the empty-Room list
 * so the same Room cannot be named two ways.
 */
export const ROOM_AUDIENCE_SQL = `
  SELECT
    COALESCE(audience.names, ARRAY[]::varchar[]) AS other_member_names,
    COALESCE(audience.ids, ARRAY[]::varchar[]) AS other_member_ids,
    (
      SELECT count(*) FROM room_agent_members ram
       WHERE ram.space_id = room.space_id AND ram.room_id = room.id
         AND ram.status = 'active'
    ) AS agent_count
    FROM (
      SELECT array_agg(u.display_name ORDER BY u.display_name, u.id) AS names,
             array_agg(u.id ORDER BY u.display_name, u.id) AS ids
        FROM users u
       WHERE u.id <> $2 AND ${roomAudienceMemberSql("room", "u")}
    ) audience`;

/**
 * One conversation's actual audience for the viewer named by `viewerParam`:
 * whether it is frozen to an earlier audience, and who besides the viewer
 * reads it — the Room's audience (`roomAudienceMemberSql`, the predicate the
 * freeze snapshot uses: every Project reader for the mainline, roster and
 * Project readability otherwise), narrowed by the conversation's own.
 */
export function conversationAudienceColumnsSql(session: string, viewerParam: string): string {
  return `EXISTS (
      SELECT 1 FROM room_conversation_audiences frozen_audience
       WHERE frozen_audience.session_id = ${session}.id AND frozen_audience.space_id = ${session}.space_id
    ) AS audience_restricted,
    COALESCE((
      SELECT array_agg(audience_user.display_name ORDER BY audience_user.display_name)
        FROM rooms audience_room
        JOIN users audience_user ON ${roomAudienceMemberSql("audience_room", "audience_user")}
       WHERE audience_room.space_id = ${session}.space_id AND audience_room.id = ${session}.room_id
         AND audience_user.id <> ${viewerParam}
         AND ${roomConversationAudienceSql(`${session}.space_id`, `${session}.id`, "audience_user.id")}
    ), ARRAY[]::varchar[]) AS audience_other_member_names`;
}

/**
 * The ids of the people `conversationAudienceColumnsSql` names, in the order of their names: what a conversation row
 * given to the personal Assistant's model attributes those names to (`rooms.conversations`). Never part of the
 * browser's conversation list.
 */
export function conversationAudienceIdsSql(session: string, viewerParam: string): string {
  return `COALESCE((
      SELECT array_agg(audience_user.id ORDER BY audience_user.display_name, audience_user.id)
        FROM rooms audience_room
        JOIN users audience_user ON ${roomAudienceMemberSql("audience_room", "audience_user")}
       WHERE audience_room.space_id = ${session}.space_id AND audience_room.id = ${session}.room_id
         AND audience_user.id <> ${viewerParam}
         AND ${roomConversationAudienceSql(`${session}.space_id`, `${session}.id`, "audience_user.id")}
    ), ARRAY[]::varchar[]) AS audience_other_member_ids`;
}

/** A conversation's own record as the personal Assistant's model reads it (`PgRoomRepository.listConversationRecords`). */
export type RoomConversationRecord = {
  id: string; space_id: string; room_id: string; project_id: string; created_at: string;
  audience: ReturnType<typeof audienceOut>; audience_other_member_ids: string[];
};

export function audienceOut(row: { audience_restricted?: boolean | null; audience_other_member_names?: string[] | null }) {
  return { restricted: row.audience_restricted === true, other_member_names: row.audience_other_member_names ?? [] };
}

export class PgRoomRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * A Room's audience as `RoomDetail` carries it, for the viewer named — the
   * same `ROOM_AUDIENCE_SQL` the conversation list splices in, so the detail
   * page and the list cannot name one Room two ways.
   */
  async audienceForViewer(
    spaceId: string,
    roomId: string,
    viewerUserId: string,
  ): Promise<{ other_member_names: string[]; other_member_ids: string[]; agent_count: number }> {
    const result = await this.db.query<{ other_member_names: string[] | null; other_member_ids: string[] | null; agent_count: string }>(
      `SELECT roster.other_member_names, roster.other_member_ids, roster.agent_count
         FROM rooms room
         LEFT JOIN LATERAL (${ROOM_AUDIENCE_SQL}) roster ON true
        WHERE room.space_id = $1 AND room.id = $3`,
      [spaceId, viewerUserId, roomId],
    );
    const row = result.rows[0];
    return {
      other_member_names: row?.other_member_names ?? [],
      other_member_ids: row?.other_member_ids ?? [],
      agent_count: Number(row?.agent_count ?? 0),
    };
  }

  async createRoom(input: {
    space_id: string;
    project_id: string;
    project_folder_id?: string | null;
    created_by_user_id: string;
    title: string;
    is_mainline?: boolean;
    personal_for_user_id?: string | null;
    now?: string;
  }): Promise<RoomRecord> {
    const now = input.now ?? new Date().toISOString();
    const result = await this.db.query<RoomRecord>(
      `INSERT INTO rooms (
         id, space_id, project_id, project_folder_id, created_by_user_id, title, status,
         created_at, updated_at, is_mainline, personal_for_user_id
       ) VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, $7, $8, $9)
       RETURNING ${ROOM_COLUMNS}`,
      [
        randomUUID(),
        input.space_id,
        input.project_id,
        input.project_folder_id ?? null,
        input.created_by_user_id,
        input.title,
        now,
        input.is_mainline ?? false,
        input.personal_for_user_id ?? null,
      ],
    );
    return required(result.rows[0], "Room insert returned no row");
  }

  /**
   * The Project's mainline Room. Created with the Project (ADR 0018 decision
   * 4) and archived by no code path, so a null here is a broken invariant
   * rather than a Project nobody has spoken to — callers that need one say so
   * instead of branching on absence.
   */
  async getMainlineRoom(spaceId: string, projectId: string): Promise<RoomRecord | null> {
    const result = await this.db.query<RoomRecord>(
      `SELECT ${ROOM_SELECT}
         FROM rooms room
        WHERE room.space_id = $1 AND room.project_id = $2
          AND room.is_mainline AND room.status = 'active'
        LIMIT 1`,
      [spaceId, projectId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * The Room whose audience is this one person, if they have one here.
   *
   * Private continuation needs somewhere to land that is not the Project's
   * shared channel, and needs to land in the *same* place next time rather
   * than accumulating a Room per continuation. The marker is cleared when
   * anyone else joins, so this only ever returns a Room that is still private
   * to them.
   *
   * It matches on the marker and `status`, not on live membership. Do not
   * remove a Room's owner. `removeUser` refuses the mainline and roster
   * removal never touches the owner row. Reuse would otherwise return a Room
   * the caller is no longer in, which `getVisibleRoom` would then 404 with no
   * replacement ever created.
   */
  async getPersonalRoom(spaceId: string, projectId: string, userId: string): Promise<RoomRecord | null> {
    const result = await this.db.query<RoomRecord>(
      `SELECT ${ROOM_SELECT}
         FROM rooms room
        WHERE room.space_id = $1 AND room.project_id = $2
          AND room.personal_for_user_id = $3 AND room.status = 'active'
        LIMIT 1`,
      [spaceId, projectId, userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * A personal Room stops being personal the moment its audience is more than
   * one person. Clearing the marker rather than refusing the addition keeps
   * roster management free of a special case, and costs only that the next
   * private continuation opens a fresh Room instead of reusing this one.
   */
  async clearPersonalMarker(spaceId: string, roomId: string): Promise<void> {
    await this.db.query(
      `UPDATE rooms SET personal_for_user_id = NULL, updated_at = now()
        WHERE space_id = $1 AND id = $2 AND personal_for_user_id IS NOT NULL`,
      [spaceId, roomId],
    );
  }

  /**
   * Make a person a member if they are not one already. Idempotent, and
   * reactivates a previously removed membership rather than failing on the
   * `(room_id, user_id)` unique — mainline membership follows Project
   * membership, so "removed" is not a state it can stay in.
   */
  async ensureUserMember(input: {
    space_id: string;
    room_id: string;
    user_id: string;
    now?: string;
  }): Promise<{ joined: boolean }> {
    const now = input.now ?? new Date().toISOString();
    const result = await this.db.query<{ joined: boolean }>(
      `INSERT INTO room_user_members (
         id, space_id, room_id, user_id, role, status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, 'member', 'active', $5, $5)
       ON CONFLICT (room_id, user_id) DO UPDATE
         SET status = 'active',
             updated_at = CASE WHEN room_user_members.status = 'active'
                               THEN room_user_members.updated_at ELSE EXCLUDED.updated_at END
       RETURNING (xmax = 0 OR updated_at = $5) AS joined`,
      [randomUUID(), input.space_id, input.room_id, input.user_id, now],
    );
    return { joined: Boolean(result.rows[0]?.joined) };
  }

  async addUserMember(input: {
    space_id: string;
    room_id: string;
    user_id: string;
    role: "owner" | "member";
    now?: string;
  }): Promise<RoomUserMemberRecord> {
    const now = input.now ?? new Date().toISOString();
    const result = await this.db.query<RoomUserMemberRecord>(
      `INSERT INTO room_user_members (
         id, space_id, room_id, user_id, role, status, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'active', $6, $6)
       RETURNING id, space_id, room_id, user_id, role, status, created_at, updated_at`,
      [randomUUID(), input.space_id, input.room_id, input.user_id, input.role, now],
    );
    return required(result.rows[0], "Room user member insert returned no row");
  }

  async addAgentMember(input: {
    space_id: string;
    room_id: string;
    agent_id: string;
    role: "manager" | "member";
    now?: string;
  }): Promise<RoomAgentMemberRecord> {
    const now = input.now ?? new Date().toISOString();
    const result = await this.db.query<RoomAgentMemberRecord>(
      `INSERT INTO room_agent_members (
         id, space_id, room_id, agent_id, role, status, trigger_policy, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'active', 'owner_only', $6, $6)
       RETURNING id, space_id, room_id, agent_id,
                 (SELECT name FROM agents
                   WHERE agents.space_id = $2 AND agents.id = $4) AS agent_name,
                 (SELECT agent_kind FROM agents
                   WHERE agents.space_id = $2 AND agents.id = $4) AS agent_kind,
                 role, status, trigger_policy, '[]'::jsonb AS private_shared_user_ids,
                 created_at, updated_at`,
      [randomUUID(), input.space_id, input.room_id, input.agent_id, input.role, now],
    );
    return required(result.rows[0], "Room agent member insert returned no row");
  }

  /** Lock roster mutations before reading membership in a fresh statement. */
  async lockRoomForTurn(spaceId: string, roomId: string): Promise<void> {
    await this.lockRoomProjectKey(spaceId, roomId);
    await this.db.query("SELECT id FROM rooms WHERE space_id = $1 AND id = $2 FOR NO KEY UPDATE", [spaceId, roomId]);
  }

  /**
   * Project before Room (`lockRoomExecutionAuthority`). An Agent's command holds
   * its Project `FOR UPDATE` and then waits for the Room, and a Room write that
   * inserts a Project-scoped row (a conversation draft, an Agent's Project link,
   * a Run) takes the Project `FOR KEY SHARE` through its foreign key. Taken after
   * the Room, the two would wait on each other, so every locked Room read takes
   * that key lock first. A Room's Project never changes.
   */
  private async lockRoomProjectKey(spaceId: string, roomId: string): Promise<void> {
    await this.db.query(
      `SELECT project.id FROM rooms room
         JOIN projects project ON project.space_id = room.space_id AND project.id = room.project_id
        WHERE room.space_id = $1 AND room.id = $2
        FOR KEY SHARE OF project`,
      [spaceId, roomId],
    );
  }

  async getVisibleRoom(
    spaceId: string,
    userId: string,
    roomId: string,
    lock: boolean | "send" = false,
  ): Promise<RoomRecord | null> {
    // Unlocked first, so a non-member never holds the Project's key lock.
    if (lock) {
      if (!await this.getVisibleRoom(spaceId, userId, roomId)) return null;
      await this.lockRoomProjectKey(spaceId, roomId);
      if (lock === "send") {
        // Independent conversations can read the roster together. A membership
        // writer still conflicts. Read visibility in a fresh snapshot after waiting.
        await this.db.query("SELECT id FROM rooms WHERE space_id=$1 AND id=$2 FOR SHARE", [spaceId, roomId]);
        return this.getVisibleRoom(spaceId, userId, roomId);
      }
    }
    const result = await this.db.query<RoomRecord>(
      `SELECT ${ROOM_SELECT}
         FROM rooms room
         JOIN room_user_members member
           ON member.room_id = room.id
          AND member.space_id = room.space_id
          AND member.user_id = $2
          AND member.status = 'active'
        WHERE room.space_id = $1
          AND room.id = $3
          AND room.status = 'active'
          AND ${ROOM_PROJECT_READABLE}
        ${lock ? "FOR NO KEY UPDATE OF room" : ""}`,
      [spaceId, userId, roomId],
    );
    return result.rows[0] ?? null;
  }

  async getRoomById(spaceId: string, roomId: string, lock = false): Promise<RoomRecord | null> {
    if (lock) await this.lockRoomProjectKey(spaceId, roomId);
    const result = await this.db.query<RoomRecord>(
      `SELECT ${ROOM_COLUMNS}
         FROM rooms
        WHERE space_id = $1 AND id = $2
        ${lock ? "FOR UPDATE" : ""}`,
      [spaceId, roomId],
    );
    return result.rows[0] ?? null;
  }

  async listVisibleRooms(input: {
    space_id: string;
    user_id: string;
    project_id?: string | null;
    limit: number;
    offset: number;
  }): Promise<{ items: RoomRecord[]; total: number }> {
    const params: unknown[] = [input.space_id, input.user_id];
    const projectClause = input.project_id
      ? `AND room.project_id = $${params.push(input.project_id)}`
      : "";
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total
         FROM rooms room
         JOIN room_user_members member
           ON member.room_id = room.id
          AND member.space_id = room.space_id
          AND member.user_id = $2
          AND member.status = 'active'
        WHERE room.space_id = $1
          AND room.status = 'active'
          AND ${ROOM_PROJECT_READABLE}
          ${projectClause}`,
      params,
    );
    const limitIndex = params.push(input.limit);
    const offsetIndex = params.push(input.offset);
    const rows = await this.db.query<RoomRecord>(
      `SELECT ${ROOM_SELECT}
         FROM rooms room
         JOIN room_user_members member
           ON member.room_id = room.id
          AND member.space_id = room.space_id
          AND member.user_id = $2
          AND member.status = 'active'
        WHERE room.space_id = $1
          AND room.status = 'active'
          AND ${ROOM_PROJECT_READABLE}
          ${projectClause}
        ORDER BY room.updated_at DESC, room.id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params,
    );
    return { items: rows.rows, total: Number(total.rows[0]?.total ?? 0) };
  }

  /**
   * The Project's Rooms index for one viewer: exactly the Rooms they are an
   * active member of — the same membership join every Room read uses, so the
   * index names no Room a direct read would refuse, and gives no count of
   * the others (ADR 0018 decision 3). The mainline leads; the rest follow by
   * creation, which message activity cannot reshuffle.
   */
  async listProjectRoomSummaries(input: {
    space_id: string;
    user_id: string;
    project_id: string;
    limit: number;
    offset: number;
  }): Promise<{
    items: Array<{
      room: RoomRecord;
      other_member_names: string[];
      person_count: number;
      agent_count: number;
      conversation_count: number;
      last_activity_at: string | null;
    }>;
    total: number;
  }> {
    const params: unknown[] = [input.space_id, input.user_id, input.project_id];
    const visible = `
         JOIN room_user_members member
           ON member.room_id = room.id
          AND member.space_id = room.space_id
          AND member.user_id = $2
          AND member.status = 'active'
        WHERE room.space_id = $1
          AND room.project_id = $3
          AND room.status = 'active'
          AND ${ROOM_PROJECT_READABLE}`;
    const total = await this.db.query<{ total: string }>(
      `SELECT count(*)::text AS total FROM rooms room ${visible}`,
      params,
    );
    const limitIndex = params.push(input.limit);
    const offsetIndex = params.push(input.offset);
    const rows = await this.db.query<RoomRecord & {
      other_member_names: string[] | null;
      agent_count: string;
      person_count: string;
      conversation_count: string;
      last_activity_at: string | Date | null;
    }>(
      `SELECT ${ROOM_SELECT},
              roster.other_member_names, roster.agent_count::text AS agent_count,
              -- Counted with the predicate the audience names use (roomAudienceMemberSql), the viewer included.
              (SELECT count(*) FROM users people WHERE ${roomAudienceMemberSql("room", "people")})::text AS person_count,
              (SELECT count(*) FROM sessions conversation
                WHERE conversation.space_id = room.space_id AND conversation.room_id = room.id
                  AND conversation.status = 'active'
                  AND ${roomConversationAudienceSql("conversation.space_id", "conversation.id", "$2")})::text AS conversation_count,
              (SELECT max(message.created_at) FROM messages message
                 JOIN sessions conversation
                   ON conversation.id = message.session_id AND conversation.space_id = message.space_id
                WHERE conversation.space_id = room.space_id AND conversation.room_id = room.id
                  AND conversation.status = 'active'
                  AND ${roomConversationAudienceSql("conversation.space_id", "conversation.id", "$2")}) AS last_activity_at
         FROM rooms room
         LEFT JOIN LATERAL (${ROOM_AUDIENCE_SQL}) roster ON true
         ${visible}
        ORDER BY room.is_mainline DESC, room.created_at DESC, room.id DESC
        LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params,
    );
    return {
      items: rows.rows.map(({ other_member_names, agent_count, person_count, conversation_count, last_activity_at, ...room }) => ({
        room,
        other_member_names: other_member_names ?? [],
        agent_count: Number(agent_count),
        person_count: Number(person_count),
        conversation_count: Number(conversation_count),
        last_activity_at: last_activity_at ? new Date(last_activity_at).toISOString() : null,
      })),
      total: Number(total.rows[0]?.total ?? 0),
    };
  }

  async listUserMembers(spaceId: string, roomId: string): Promise<RoomUserMemberRecord[]> {
    const result = await this.db.query<RoomUserMemberRecord>(
      `SELECT id, space_id, room_id, user_id, role, status, created_at, updated_at
         FROM room_user_members
        WHERE space_id = $1 AND room_id = $2 AND status = 'active'
        ORDER BY role DESC, created_at ASC, id ASC`,
      [spaceId, roomId],
    );
    return result.rows;
  }

  async listAgentMembers(spaceId: string, roomId: string, viewerUserId?: string): Promise<RoomAgentMemberRecord[]> {
    const result = await this.db.query<RoomAgentMemberRecord & {
      host_status: string | null;
      last_heartbeat_at: string | null;
      host_owner_user_id: string | null;
    }>(
      `SELECT member.id, member.space_id, member.room_id, member.agent_id,
              agent.name AS agent_name, agent.agent_kind,
              COALESCE((
                SELECT jsonb_agg(grant_row.grantee_user_id ORDER BY grant_row.grantee_user_id)
                  FROM room_agent_access_grants grant_row
                  JOIN rooms grant_room ON grant_room.space_id=grant_row.space_id AND grant_room.id=grant_row.room_id
                 WHERE grant_row.space_id = member.space_id
                   AND grant_row.room_id = member.room_id
                   AND grant_row.agent_id = member.agent_id
                   AND ${effectiveRoomAgentGrantSql("agent", "grant_row", "grant_room")}
                   AND ${roomAgentUseSql("agent", "grant_row.grantee_user_id", "grant_row.room_id")}
              ), '[]'::jsonb) AS private_shared_user_ids,
              member.role, member.status, member.trigger_policy,
              host.name AS host_name, binding.workspace_mode,
              host.status AS host_status,
              host.last_heartbeat_at, host.owner_user_id AS host_owner_user_id,
              member.created_at, member.updated_at
         FROM room_agent_members member
         JOIN agents agent
           ON agent.space_id = member.space_id AND agent.id = member.agent_id
         LEFT JOIN LATERAL (
           SELECT profile.execution_host_id, profile.workspace_mode
             FROM agent_runtime_profiles profile
            WHERE profile.space_id = member.space_id
              AND profile.agent_id = member.agent_id
              AND profile.enabled = true
            ORDER BY profile.is_default DESC, profile.created_at ASC, profile.id ASC
            LIMIT 1
         ) binding ON true
         LEFT JOIN hosts host ON host.id = binding.execution_host_id
        WHERE member.space_id = $1 AND member.room_id = $2
          AND member.status = 'active' AND agent.status = 'active'
        ORDER BY member.role DESC, member.created_at ASC, member.id ASC`,
      [spaceId, roomId],
    );
    // Exactly `RoomAgentMember`: the Host's raw status, heartbeat and owner stay here, read only as the two flags.
    return result.rows.map((row) => ({
      id: row.id,
      space_id: row.space_id,
      room_id: row.room_id,
      agent_id: row.agent_id,
      agent_name: row.agent_name,
      agent_kind: row.agent_kind,
      role: row.role,
      status: row.status,
      trigger_policy: row.trigger_policy,
      host_name: row.host_name ?? null,
      workspace_mode: row.workspace_mode ?? null,
      host_online: row.host_status === "online" && !isStale(row.last_heartbeat_at),
      host_owner_is_me: row.host_owner_user_id !== null && row.host_owner_user_id === viewerUserId,
      private_shared_user_ids: row.private_shared_user_ids,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }));
  }

  /**
   * One Room conversation as the viewer may read it. The Room's own read gate
   * is the caller's (`requireRoom`); this adds the conversation's audience, so
   * a conversation frozen before the viewer joined is absent, not forbidden.
   */
  async conversationChair(spaceId: string, sessionId: string) {
    return (await this.db.query<{chair: string | null}>(
      "SELECT metadata_json->>'chair_agent_id' AS chair FROM sessions WHERE space_id=$1 AND id=$2 AND room_id IS NOT NULL",
      [spaceId, sessionId],
    )).rows[0]?.chair ?? null;
  }

  async getConversation(
    spaceId: string,
    roomId: string,
    sessionId: string,
    viewerUserId: string,
  ): Promise<SessionOut | null> {
    const result = await this.db.query<{
      id: string;
      space_id: string;
      room_id: string;
      project_id: string;
      project_folder_id: string | null;
      title: string | null;
      status: string;
      created_at: string;
      updated_at: string;
      audience_restricted: boolean;
      audience_other_member_names: string[] | null;
    }>(
      `SELECT id, space_id, room_id, project_id, project_folder_id,
              title, status, created_at, updated_at,
              ${conversationAudienceColumnsSql("sessions", "$4")}
         FROM sessions
        WHERE space_id = $1
          AND room_id = $2
          AND id = $3
          AND status = 'active'
          AND ${roomConversationAudienceSql("sessions.space_id", "sessions.id", "$4")}`,
      [spaceId, roomId, sessionId, viewerUserId],
    );
    const row = result.rows[0];
    if (!row) return null;
    const { audience_restricted, audience_other_member_names, ...conversation } = row;
    return {
      ...conversation,
      user_id: null,
      project_folder_id: conversation.project_folder_id,
      audience: audienceOut({ audience_restricted, audience_other_member_names }),
    } as SessionOut;
  }

  /**
   * Whether this conversation's own audience admits the viewer, whatever its
   * list (active, archived, recycle bin). Lifecycle commands that address a
   * conversation by id call it, so a frozen conversation answers 404 to
   * someone outside it exactly as a missing one does.
   */
  async conversationAudienceAdmits(spaceId: string, sessionId: string, viewerUserId: string): Promise<boolean> {
    const result = await this.db.query<{ admitted: boolean }>(
      `SELECT ${roomConversationAudienceSql("$1::varchar", "$2::varchar", "$3::varchar")} AS admitted`,
      [spaceId, sessionId, viewerUserId],
    );
    return result.rows[0]?.admitted === true;
  }

  async deleteEmptyConversation(spaceId: string, roomId: string, sessionId: string): Promise<boolean> {
    const locked = await this.db.query(
      "SELECT id FROM sessions WHERE space_id = $1 AND room_id = $2 AND id = $3 AND status = 'active' FOR UPDATE",
      [spaceId, roomId, sessionId],
    );
    if (!locked.rowCount) return false;
    const result = await this.db.query(
      `UPDATE sessions s SET ${moveToTrashSql()}
        WHERE s.space_id = $1 AND s.room_id = $2 AND s.id = $3 AND ${roomConversationEmptySql()}`,
      [spaceId, roomId, sessionId],
    );
    return Boolean(result.rowCount);
  }

  async deleteConversation(spaceId: string, roomId: string, sessionId: string) {
    const locked = await this.db.query(
      "SELECT id FROM sessions WHERE space_id = $1 AND room_id = $2 AND id = $3 AND status IN ('active', 'archived') FOR UPDATE",
      [spaceId, roomId, sessionId],
    );
    if (!locked.rowCount) return "missing";
    const result = await this.db.query(
      `UPDATE sessions s SET ${moveToTrashSql()}
        WHERE s.space_id = $1 AND s.room_id = $2 AND s.id = $3 AND (${roomConversationCanArchiveSql()})`,
      [spaceId, roomId, sessionId],
    );
    return result.rowCount ? "changed" : "busy";
  }

  async setConversationArchived(spaceId: string, roomId: string, sessionId: string, archive: boolean) {
    const current = await this.db.query<{ status: string }>(
      "SELECT status FROM sessions WHERE space_id = $1 AND room_id = $2 AND id = $3 AND status IN ('active', 'archived') FOR UPDATE",
      [spaceId, roomId, sessionId],
    );
    if (!current.rows[0]) return "missing";
    const status = archive ? "archived" : "active";
    if (current.rows[0].status === status) return "changed";
    const result = await this.db.query(
      `UPDATE sessions s SET status = $4, updated_at = now()
        WHERE s.space_id = $1 AND s.room_id = $2 AND s.id = $3
          AND ($4 = 'active' OR (${roomConversationCanArchiveSql()}))`,
      [spaceId, roomId, sessionId, status],
    );
    return result.rowCount ? "changed" : "busy";
  }

  async listConversations(input: {
    space_id: string;
    room_id: string;
    /** Conversations frozen to an audience without this person are not listed or counted. */
    viewer_user_id: string;
    limit: number;
    offset: number;
    status?: RoomConversationListStatus;
    knownRevision?: string;
  }, snapshotPool?: Queryable): Promise<{ items: Array<SessionOut & RoomConversationListExtras>; total: number; revision?: string; unchanged?: true }> {
    const status = input.status ?? "active";
    // The recycle bin lists only conversations the bin itself put there and
    // can still restore: a legacy `deleted` row (no deleted_at) and one past
    // its retention window are not offered.
    const listed = (param: string) => status === "deleted"
      ? `s.status = ${param} AND ${restorableFromTrashSql("s")}`
      : `s.status = ${param}`;
    const args = [input.space_id, input.room_id, status, input.viewer_user_id];
    const projection = `SELECT s.id, s.space_id, s.room_id, s.project_id, s.title, s.status, s.created_at, s.updated_at,
              last.created_at AS last_message_at,
              ${conversationAudienceColumnsSql("s", "$4")},
              s.deleted_at,
              s.deleted_at + ${TRASH_RETENTION_INTERVAL_SQL} AS purge_after,
              (s.status = 'active' AND ${roomConversationEmptySql()}) AS can_delete_empty,
              ${conversationHasUnfinishedAgentsSql('s')} AS is_running
         FROM sessions s
         LEFT JOIN LATERAL (
           SELECT m.created_at FROM messages m
            WHERE m.space_id = s.space_id AND m.session_id = s.id
              AND m.role IN ('user', 'assistant')
              AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "s.space_id", sessionParam: "s.id" })}
            ORDER BY m.created_at DESC, m.id DESC LIMIT 1
         ) last ON true
        WHERE s.space_id = $1 AND s.room_id = $2 AND ${listed("$3")}
          AND ${roomConversationAudienceSql("s.space_id", "s.id", "$4")}`;
    // A changed database dependency may affect only a hidden thread. Recompute
    // the public revision from visible ordering, Run state and audience labels.
    type ListRow = {
      id: string;
      space_id: string;
      room_id: string;
      project_id: string;
      title: string | null;
      status: string;
      created_at: string;
      updated_at: string;
      last_message_at: string | null;
      is_running: boolean;
      can_delete_empty: boolean;
      deleted_at: string | null;
      purge_after: string | null;
      audience_restricted: boolean;
      audience_other_member_names: string[] | null;
    };
    const order = `${status === "deleted" ? "deleted_at DESC," : ""} COALESCE(last_message_at, created_at) DESC, id DESC`;
    let revision: string | undefined;
    let total: number;
    let rows: ListRow[];
    const cache = input.knownRevision !== undefined && snapshotPool
      ? await probeConversationList(this.db, snapshotPool, input.space_id, input.room_id, input.viewer_user_id, status, input.limit)
      : undefined;
    if (cache?.current) {
      total = cache.current.total;
      revision = cache.current.revision;
      if (input.offset === 0 && revision === input.knownRevision) return { items: [], total, revision, unchanged: true };
      rows = (await this.db.query<ListRow>(
        `SELECT * FROM (${projection}) visible ORDER BY ${order} LIMIT $5 OFFSET $6`,
        [...args, input.limit, input.offset],
      )).rows;
    } else if (input.knownRevision !== undefined) {
      // The page and its stamp share the same statement snapshot. The aggregate
      // always returns a row even for an empty Room or an unchanged page.
      const result = await this.db.query<{ revision: string; total: number; expires_at: string | null; items: ListRow[] }>(
        `WITH visible AS MATERIALIZED (${projection}),
              stamp AS (
                SELECT md5(jsonb_build_array($1::text,$2::text,$3::text,$4::text,$5::bigint,
                       COALESCE(string_agg(md5(to_jsonb(visible)::text), '' ORDER BY id), ''))::text) AS revision,
                       count(*)::int AS total, ${status === "deleted" ? "min(purge_after)::text" : "NULL::text"} AS expires_at FROM visible
              )
         SELECT revision, total, expires_at, COALESCE((
           SELECT json_agg(page ORDER BY ${order}) FROM (
             SELECT * FROM visible WHERE $6::bigint > 0 OR stamp.revision <> $7 ORDER BY ${order} LIMIT $5 OFFSET $6
           ) page
         ), '[]'::json) AS items FROM stamp`,
        [...args, input.limit, input.offset, input.knownRevision],
      );
      ({ revision, total, items: rows } = result.rows[0]);
      await cache?.remember(revision, total, result.rows[0].expires_at);
      if (input.offset === 0 && revision === input.knownRevision) return { items: [], total, revision, unchanged: true };
    } else {
      const result = await this.db.query<{ total: string }>(
        `SELECT count(*)::text AS total FROM sessions s
          WHERE s.space_id = $1 AND s.room_id = $2 AND ${listed("$3")}
            AND ${roomConversationAudienceSql("s.space_id", "s.id", "$4")}`, args,
      );
      total = Number(result.rows[0]?.total ?? 0);
      rows = (await this.db.query<ListRow>(
        `SELECT * FROM (${projection}) visible ORDER BY ${order} LIMIT $5 OFFSET $6`,
        [...args, input.limit, input.offset],
      )).rows;
    }
    return {
      items: rows.map(({ deleted_at, purge_after, audience_restricted, audience_other_member_names, ...row }) => ({
        ...row,
        created_at: new Date(row.created_at).toISOString(),
        updated_at: new Date(row.updated_at).toISOString(),
        audience: audienceOut({ audience_restricted, audience_other_member_names }),
        ...(status === "deleted" && deleted_at && purge_after
          ? { deleted_at: new Date(deleted_at).toISOString(), purge_after: new Date(purge_after).toISOString() }
          : {}),
        last_message_at: row.last_message_at ? new Date(row.last_message_at).toISOString() : null,
        user_id: null,
        project_folder_id: null,
      })),
      total,
      ...(revision ? { revision } : {}),
    };
  }

  /**
   * One page of a Room's active conversations as their own records, for the personal Assistant's model
   * (`rooms.conversations`): each one's id, Space, Room, Project and creation time, and who besides the viewer reads it
   * (names, and the ids they are attributed to). The same rows as the browser's active list — the conversations whose
   * audience admits the viewer — but ordered and paged by what the row itself gives (`created_at`, then `id`, newest
   * first), so nothing the model is not given moves a conversation between pages: no message, title or Run is read,
   * nothing is counted and no revision is computed. `updated_at` is not given: a message or a new title moves it.
   */
  async listConversationRecords(input: {
    space_id: string; room_id: string; viewer_user_id: string; limit: number; offset: number;
  }): Promise<RoomConversationRecord[]> {
    const rows = (await this.db.query<{
      id: string; space_id: string; room_id: string; project_id: string; created_at: string;
      audience_restricted: boolean; audience_other_member_names: string[] | null; audience_other_member_ids: string[];
    }>(
      `SELECT s.id, s.space_id, s.room_id, s.project_id, s.created_at,
              ${conversationAudienceColumnsSql("s", "$3")},
              ${conversationAudienceIdsSql("s", "$3")}
         FROM sessions s
        WHERE s.space_id = $1 AND s.room_id = $2 AND s.status = 'active'
          AND ${roomConversationAudienceSql("s.space_id", "s.id", "$3")}
        ORDER BY s.created_at DESC, s.id DESC
        LIMIT $4 OFFSET $5`,
      [input.space_id, input.room_id, input.viewer_user_id, input.limit, input.offset],
    )).rows;
    return rows.map(({ audience_restricted, audience_other_member_names, created_at, ...row }) => ({
      ...row, created_at: new Date(created_at).toISOString(),
      audience: audienceOut({ audience_restricted, audience_other_member_names }),
    }));
  }

  async listConversationTaskGroupIds(
    spaceId: string,
    roomId: string,
    sessionId: string,
  ): Promise<string[]> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id
         FROM agent_run_groups
        WHERE space_id = $1
          AND room_id = $2
          AND session_id = $3
        ORDER BY created_at ASC, id ASC`,
      [spaceId, roomId, sessionId],
    );
    return result.rows.map((row) => row.id);
  }
}

export type RoomConversationListStatus = "active" | "archived" | "deleted";
type RoomConversationListExtras = {
  last_message_at: string | null;
  is_running: boolean;
  can_delete_empty: boolean;
  deleted_at?: string;
  purge_after?: string;
  audience: { restricted: boolean; other_member_names: string[] };
};

/** Both delete commands move the conversation to the recycle bin, remembering its list. */
function moveToTrashSql(): string {
  return `status = 'deleted', deleted_from_status = s.status, deleted_at = now(), updated_at = now()`;
}

// The list uses this as a hint. Deletion rechecks it under the conversation lock.
function roomConversationCanArchiveSql(): string {
  return `NOT (${conversationHasUnfinishedAgentsSql("s")})
    AND NOT EXISTS (SELECT 1 FROM room_queued_messages WHERE space_id = s.space_id AND session_id = s.id AND status = 'queued')
    AND NOT EXISTS (SELECT 1 FROM room_discussions WHERE space_id = s.space_id AND session_id = s.id AND status IN ('active', 'cap_reached'))
    AND NOT EXISTS (SELECT 1 FROM conversation_execution_contexts WHERE space_id = s.space_id AND session_id = s.id AND dispatch_lock_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM gmail_digests WHERE space_id = s.space_id AND session_id = s.id AND status = 'active')`;
}

function roomConversationEmptySql(): string {
  return `s.head_message_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM messages WHERE space_id = s.space_id AND session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM runs WHERE space_id = s.space_id AND session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM agent_run_groups WHERE space_id = s.space_id AND session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM room_queued_messages WHERE space_id = s.space_id AND session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM conversation_folder_access_grants WHERE space_id = s.space_id AND session_id = s.id)
    AND NOT EXISTS (SELECT 1 FROM host_threads WHERE space_id = s.space_id AND session_id = s.id AND vendor_session_id IS NOT NULL)
    AND NOT EXISTS (SELECT 1 FROM conversation_execution_contexts WHERE space_id = s.space_id AND session_id = s.id AND dispatch_lock_id IS NOT NULL)`;
}

function required<T>(value: T | null | undefined, message: string): T {
  if (!value) throw new Error(message);
  return value;
}

/**
 * A Room conversation as the wire carries it (`RoomConversationSchema`): ISO
 * times, and no `user_id` — a Room conversation belongs to its Room, not to
 * one person.
 */
export function roomConversationOut(session: {
  id: string;
  space_id: string;
  room_id?: string | null;
  project_id?: string | null;
  project_folder_id?: string | null;
  title?: string | null;
  status: string;
  created_at: unknown;
  updated_at: unknown;
}): RoomConversation {
  const iso = (value: unknown) => value instanceof Date ? value.toISOString() : String(value);
  return {
    id: session.id,
    space_id: session.space_id,
    room_id: session.room_id!,
    project_id: session.project_id!,
    project_folder_id: session.project_folder_id ?? null,
    title: session.title ?? null,
    status: session.status,
    created_at: iso(session.created_at),
    updated_at: iso(session.updated_at),
  };
}
