import { roomDirectorySql } from "../sessions/directorySql.js";
import { readTransferMessage } from './transferMessage.js';
import { roomReplyBriefProjection } from "../projects/briefConversationProjection.js";
import {publicRoom} from './repository.js';
import { PgConversationExecutionContextRepository } from "../sessions/executionContextRepository.js";
import { PgRoomRosterRepository } from "./rosterRepository.js";
import type { ConversationAccountRefusal } from "@rainver/protocol";
import { RoomMutationError, roomRefusal } from "./roomMutationError.js";
import { defaultRoomDelegationBudget } from "./delegationBudget.js";
import type { ServerConfig } from "../../config.js";
import { withStatementBudget } from "../../db/boundStatements.js";
import { getDbPool } from "../../db/pool.js";
import type { AgentGroupMessageRecipientSegment, RoomCoordinationTarget } from "../agentGroups/service.js";
import { HttpError, type Queryable, bestEffortStep, dateIso, listPageOf, listPageSql, type ListPageRow, withQueryableTransaction, withReadSnapshot } from "../routeUtils/common.js";
import { PgSessionRepository } from "../sessions/repository.js";
import { PgRunRepository } from "../runs/repository.js";
import type { AgentRunRecord } from "../runs/repository.js";
import { COMPLETED_TURN_NOT_RETRIED, ROOM_TURN_PARTLY_COMPLETED_NOT_RETRIED } from "../runs/turnReadModel.js";
import { visibleRoomTranscriptSql } from "../sessions/messagePath.js";
import {
  assertProjectWriter,
  assertProjectWriterForMutation,
  assertProjectReadableLocked,
  lockActiveProjectForMutation, lockProjectAudience, canWriteProject, assertProjectReadable } from "../projects/access.js";
import { PgProjectFolderRepository } from "../projectFolders/repository.js";
import {
  ConversationTurnInProgressError,
  PgConversationRuntimeSessionRepository,
} from "../sessions/conversationRuntimeSessionRepository.js";
import { PgRoomRepository, ROOM_AUDIENCE_SQL, audienceOut, conversationAudienceColumnsSql, type RoomConversationListStatus, type RoomRecord } from "./repository.js";
import { restoreConversationFromTrash } from "./conversationTrash.js";
import { RoomReferenceService } from "./referenceService.js";
import { roomDispatchRuntime, type ReadRoomProjectGuidance } from "./dispatchRuntime.js";
import type { ManagedAssistantPreparation } from "../agents/spaceAssistantService.js";
import type { UnattendedTurn } from "../agents/chatOperations.js";
import type { ConversationInputPart, RoomAgentPresetRequest, RoomDetail, RoomLiveTarget, RoomMessageTextOrigin, RuntimeSessionConfigSelection, ThreadReferencePick } from "@rainver/protocol";
import { recordRoomMessageTextOrigin } from "./messageTextOrigin.js";
import { listModelRoomMessages, type RoomMessageTextWindow } from "./modelTranscript.js";
import { hasPotentialRoomLiveInput, liveInputRecipient, liveTargetUnavailable, recordRoomLiveInput, roomLiveInputCandidates, type RoomLiveInputReceipt } from "./liveInputRouting.js";
import { LiveInputRefusal } from "../runs/liveInputService.js";
import { contentReadSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { RoomRosterService, lockConversationAgentThread } from "./rosterService.js";
import { requestRoomConversationTitle } from "./conversationTitleService.js";
import type { readVisibleProposal } from "../proposals/repository.js";
import { proposalContinuations } from "../proposals/applyRuntime.js";
import { PgRoomDiscussionRepository } from "./discussionRepository.js";
import { enqueueRoomMessage, isTurnTaken, listQueuedRoomMessages, withdrawQueuedRoomMessage } from "./messageQueueStore.js";
import { hasQueuedRoomMessage, lockRoomConversationQueue } from "./messageQueueState.js";
import { PLAIN_STATUS_RESPONSE_POLICY, ROOM_SETTINGS_POLICY } from "../systemActions/conversationPolicy.js";
import { ConversationBackendError, PgConversationBackendRepository } from "../sessions/conversationBackendRepository.js";
import { retryConversationSessionConfig } from "../sessions/sessionConfig.js";
import { ConversationInputError, ConversationInputService, type PreparedConversationInputPart } from "../sessions/conversationInputService.js";
import { ConversationInputCapabilityError, assertConversationInputCapabilities, assertConversationInputResourceTools } from "../sessions/conversationInputCapabilities.js";
import { RUN_NOTICE_KEY, runNotice, type MessageOut } from "@rainver/protocol";

export interface RoomIdentity {
  spaceId: string;
  userId: string;
}

export class RoomService {
  private readonly references: RoomReferenceService;

  constructor(
    private readonly config: ServerConfig,
    private readonly pool: Queryable,
  ) {
    this.references = new RoomReferenceService();
  }

  static fromConfig(config: ServerConfig): RoomService {
    if (!config.databaseUrl) throw new HttpError(502, "SERVER_DATABASE_URL is required");
    return new RoomService(config, getDbPool(config.databaseUrl));
  }

  private rosterService(): RoomRosterService {
    return new RoomRosterService(this.pool);
  }

  /**
   * Open a Room: a second audience inside a Project (ADR 0018 decision 1).
   *
   * It creates a Room and nothing else. No Assistant is provisioned — a
   * channel nobody has spoken in needs no manager, and seeding one resolves a
   * prompt asset and locks the Space row, which is failure this action should
   * not carry. A Conversation is opened separately by the explicit draft
   * action, so abandoning a Room still leaves no conversation behind.
   */
  async createRoom(identity: RoomIdentity, input: {
    project_id: string;
    project_folder_id?: string | null;
    title: string;
    personal?: boolean;
    // `RoomDetail`, not a structural echo of it. The schema is `.strict()`
    // with every field required and nothing validates a response at runtime,
    // so the annotation is the only thing that makes a missed branch a
    // compile error rather than an `undefined` a consumer reads as `false`.
  }): Promise<RoomDetail> {
    await assertProjectWriter(
      this.pool,
      identity.spaceId,
      input.project_id,
      identity.userId,
    );
    return withQueryableTransaction(this.pool, async (client) => {
      // The Project lock decides the mainline and personal-Room uniqueness
      // below. Do not lock the Space row here. Assistant provisioning runs on
      // the first message.
      await lockActiveProjectForMutation(client, identity.spaceId, input.project_id);
      await assertProjectWriter(
        client,
        identity.spaceId,
        input.project_id,
        identity.userId,
      );
      await assertProjectReadableLocked(
        client,
        identity.spaceId,
        input.project_id,
        identity.userId,
      );
      if (input.project_folder_id) {
        const folder = await new PgProjectFolderRepository(client, this.config).get(
          identity,
          input.project_id,
          input.project_folder_id,
        );
        if (!folder || folder.status !== "active") {
          throw new RoomMutationError(
            422,
            "project_folder_id must identify an active folder in this Project",
          );
        }
      }
      const repository = new PgRoomRepository(client);
      // A Room opened here is never the mainline: that one is created with the
      // Project. A personal Room is reused rather than duplicated, under the
      // Project lock taken above so two concurrent continuations cannot both
      // open one.
      if (input.personal) {
        const existingPersonal = await repository.getPersonalRoom(
          identity.spaceId,
          input.project_id,
          identity.userId,
        );
        if (existingPersonal) {
          return {
            room: publicRoom(existingPersonal),
            user_members: await repository.listUserMembers(identity.spaceId, existingPersonal.id),
            agent_members: await repository.listAgentMembers(identity.spaceId, existingPersonal.id, identity.userId),
            viewer_can_write: true,
            ...(await new PgRoomRepository(client).audienceForViewer(identity.spaceId, existingPersonal.id, identity.userId)),
          };
        }
      }
      const room = await repository.createRoom({
        space_id: identity.spaceId,
        project_id: input.project_id,
        project_folder_id: input.project_folder_id ?? null,
        created_by_user_id: identity.userId,
        title: requiredText(input.title, "title"),
        is_mainline: false,
        personal_for_user_id: input.personal ? identity.userId : null,
      });
      await repository.addUserMember({
        space_id: identity.spaceId,
        room_id: room.id,
        user_id: identity.userId,
        role: "owner",
      });
      return {
        room:publicRoom(room),
        user_members: await repository.listUserMembers(identity.spaceId, room.id),
        agent_members: await repository.listAgentMembers(identity.spaceId, room.id, identity.userId),
        // Whoever just opened it can write the Project — `createRoom` asserts
        // that above — but it is stated rather than assumed, because the
        // response is a `RoomDetail` and every one of those carries it.
        viewer_can_write: true,
        ...(await new PgRoomRepository(client).audienceForViewer(identity.spaceId, room.id, identity.userId)),
      };
    });
  }

  async listRooms(identity: RoomIdentity, input: {
    project_id?: string | null;
    limit: number;
    offset: number;
  }) {
    // The count and page share one snapshot. Like every general Room
    // projection, the list redacts saved runtime and model defaults.
    const result = await withReadSnapshot(this.pool, tx => new PgRoomRepository(tx).listVisibleRooms({
      space_id: identity.spaceId,
      user_id: identity.userId,
      project_id: input.project_id ?? null,
      limit: input.limit,
      offset: input.offset,
    }));
    return { items: result.items.map(publicRoom), total: result.total, limit: input.limit, offset: input.offset };
  }

  listAgentCandidates(identity: RoomIdentity, roomId: string, input: { limit: number; offset: number; q?: string | null; source_role_id?: string | null }) {
    return this.rosterService().listAgentCandidates(identity, roomId, input);
  }

  addAgent(identity: RoomIdentity, roomId: string, input: {
    agent_id: string;
    share_private_with_member_ids?: string[];
    confirm_room_share?: boolean;
    restore_workspace?: boolean;
  }) {
    return this.rosterService().addExistingAgent(identity, roomId, input);
  }

  addAgentPreset(identity: RoomIdentity, roomId: string, input: {
    preset_id: string;
    name?: string | null;
    confirm_room_share?: boolean;
    execution?: RoomAgentPresetRequest["execution"];
  }) {
    return this.rosterService().addPresetAgent(identity, roomId, input);
  }

  removeAgent(identity: RoomIdentity, roomId: string, agentId: string) {
    return this.rosterService().removeAgent(identity, roomId, agentId);
  }

  resetAgentContext(identity: RoomIdentity, roomId: string, agentId: string, sessionId?: string) {
    return this.rosterService().resetAgentContext(identity, roomId, agentId, sessionId);
  }

  /**
   * A person's request for one Agent to write a summary of the conversation so
   * far: a handoff-shaped turn into the Agent's current vendor session, which
   * continues afterwards. The summary is an Artifact on the Project and is
   * announced in the Room when written (`runs/chatTurnFinalizer.ts`).
   * `compact`: the Agent's next turn opens from it. `idle`: the scheduler
   * asked, on the owner's standing setting (`idleSummary.ts`): an unattended
   * turn that neither announces itself nor moves the conversation in a list.
   */
  async summarizeAgentContext(identity: RoomIdentity, roomId: string, agentId: string,
    options: { sessionId?: string; compact?: boolean; idle?: boolean } = {}): Promise<RoomDetail> {
    await withQueryableTransaction(this.pool, async (client) => {
      const rooms = new PgRoomRepository(client);
      const room = await requireRoom(rooms, identity, roomId, true);
      const thread = await lockConversationAgentThread(client, identity, room.id, agentId, options.sessionId);
      const activity = options.idle ? (await client.query<{ updated_at: string }>(
        "SELECT updated_at::text AS updated_at FROM sessions WHERE space_id = $1 AND id = $2", [identity.spaceId, thread.session_id])).rows[0]!.updated_at : null;
      if (thread.host_owner_user_id !== identity.userId) {
        throw summaryRefusal(403, "summary_not_owner", "Only the execution host owner can ask this Agent for a summary");
      }
      if (thread.dispatch_lock_id) {
        throw summaryRefusal(409, "summary_busy", "The Host-bound Agent is still handling a Room turn; ask for a summary after it finishes");
      }
      if (!thread.vendor_session_id) throw summaryRefusal(409, "summary_empty", "This Agent's session has nothing to summarize yet");
      const content = "Write a summary of this conversation so far, for the record.";
      await this.dispatchRoomMessage(client, rooms, room, identity, thread.session_id, {
        content,
        focus_refs: null,
        routing_mode: "direct",
        recipient_segments: [{ recipient_agent_ids: [agentId], content }],
        backends: [],
        input_parts: [],
        kind: "agent_summary",
        summary_agent_id: agentId,
        summary: { ...(options.compact ? { compact: true as const } : {}), ...(options.idle ? { idle: true as const } : {}) },
      });
      if (activity) await client.query("UPDATE sessions SET updated_at = $3::timestamptz WHERE space_id = $1 AND id = $2", [identity.spaceId, thread.session_id, activity]);
    });
    return this.getRoom(identity, roomId);
  }

  restartFromSummary(identity: RoomIdentity, roomId: string, agentId: string) {
    return this.rosterService().restartFromSummary(identity, roomId, agentId);
  }

  inviteUser(identity: RoomIdentity, roomId: string, input: {
    user_id: string;
    confirm_owned_private_agent_shares?: boolean;
  }) {
    return this.rosterService().inviteUser(identity, roomId, input);
  }

  listInvitations(identity: RoomIdentity, roomId: string, input: { limit: number; offset: number; invitation_id?: string }) {
    return this.rosterService().listInvitations(identity, roomId, input);
  }

  listPendingApprovals(identity: RoomIdentity, input: { limit: number; offset: number }) {
    return this.rosterService().listPendingApprovals(identity, input);
  }

  decideInvitation(identity: RoomIdentity, roomId: string, invitationId: string, input: {
    agent_id: string;
    decision: "approved" | "rejected";
  }) {
    return this.rosterService().decideInvitation(identity, roomId, invitationId, input);
  }

  /**
   * The Project's mainline Room, for the chat panel.
   *
   * Membership is Project membership: a reader who is not on the roster yet is
   * enrolled here, on first open, rather than by syncing rosters whenever
   * Project membership changes — one place, no drift.
   *
   * Always returns a Room. Since ADR 0018 decision 4 every Project is created
   * with its mainline and no path archives it, so absence is a broken
   * invariant, not a Project nobody has started. Reporting a missing mainline
   * as 500 keeps callers from handling a null.
   */
  async getProjectMainline(
    identity: RoomIdentity,
    projectId: string,
  ): Promise<{ room: RoomRecord; joined: boolean; viewer_can_write: boolean }> {
    await assertProjectReadable(this.pool, identity.spaceId, projectId, identity.userId);
    return withQueryableTransaction(this.pool, async (client) => {
      const repository = new PgRoomRepository(client);
      const room = await repository.getMainlineRoom(identity.spaceId, projectId);
      const viewerCanWrite = await canWriteProject(client, identity.spaceId, projectId, identity.userId);
      if (!room) throw new HttpError(500, "Project has no mainline Room");
      const { joined } = await repository.ensureUserMember({
        space_id: identity.spaceId,
        room_id: room.id,
        user_id: identity.userId,
      });
      if (joined) await new PgRoomRosterRepository(client).incrementRosterRevision(identity.spaceId, room.id);
      return { room:publicRoom(room), joined, viewer_can_write: viewerCanWrite };
    });
  }

  /** The same Project read gate as entering it, without enrolling anyone. */
  private async readProjectWriteAccess(identity: RoomIdentity, projectId: string): Promise<boolean> {
    await assertProjectReadable(this.pool, identity.spaceId, projectId, identity.userId);
    return canWriteProject(this.pool, identity.spaceId, projectId, identity.userId);
  }

  /**
   * The Project's Rooms, as the viewer may see them: the mainline and every
   * limited Room they are an active member of, each with its audience and
   * size. Opening it enrols the viewer in the mainline like every other
   * Project conversation entry. A limited Room the viewer is not in is absent,
   * not counted and not hinted at (ADR 0018 decision 3).
   */
  async listProjectRooms(
    identity: RoomIdentity,
    projectId: string,
    input: { limit: number; offset: number },
  ) {
    const { viewer_can_write: viewerCanWrite } = await this.getProjectMainline(identity, projectId);
    const page = await new PgRoomRepository(this.pool).listProjectRoomSummaries({
      space_id: identity.spaceId,
      user_id: identity.userId,
      project_id: projectId,
      limit: input.limit,
      offset: input.offset,
    });
    return { ...page, limit: input.limit, offset: input.offset, viewer_can_write: viewerCanWrite };
  }

  /**
   * Every conversation in the Project the viewer can see, as one list.
   *
   * Rooms are where conversations live; a Project is where they are read.
   * One list. The mainline's conversations lead, then the rest by last
   * activity. Do not make the reader open each Room to see what was discussed.
   * Opening this enrols the viewer in the mainline the same way opening the
   * Project does, so a member who was never invited to a topic Room still
   * sees the Project's conversation. `enrol: false` is the pure read a
   * directory uses to expand, page or refresh a Project without entering it:
   * it lists only the Rooms the viewer is already in and changes no roster.
   */
  async listProjectConversations(
    identity: RoomIdentity,
    projectId: string,
    input: { limit: number; offset: number; enrol?: boolean },
  ): Promise<{
    items: Array<{
      id: string; room_id: string; room_title: string; room_is_mainline: boolean;
      room_other_member_names: string[]; room_agent_count: number;
      title: string | null; created_at: string; last_message_at: string | null;
      last_message_role: string | null; last_message_preview: string | null; message_count: number;
      last_message_notice: { kind: "failed" | "review"; error_code: string | null } | null;
      audience: { restricted: boolean; other_member_names: string[] };
    }>;
    empty_rooms: Array<{
      room_id: string; room_is_mainline: boolean;
      room_other_member_names: string[]; room_agent_count: number;
    }>;
    total: number; limit: number; offset: number; viewer_can_write: boolean;
    /** `listPageSql` version of the whole conversation list this page was cut from (same snapshot as `total`); null only for an empty list. */
    list_version: string | null;
  }> {
    const viewerCanWrite = input.enrol === false
      ? await this.readProjectWriteAccess(identity, projectId)
      : (await this.getProjectMainline(identity, projectId)).viewer_can_write;
    const params = [identity.spaceId, identity.userId, projectId];
    const { fromRooms, visible, latestMessage } = roomDirectorySql();
    // Total, version and page from one statement: one snapshot of one list.
    // The list carries only what orders it and the cheap row facts; audience,
    // roster and message count are read for the page's rows. Activity, unread and
    // merge state are not here: every list reads them as conversation statuses.
    const listed = listPageOf((await this.pool.query<ListPageRow<{
      id: string; room_id: string; room_title: string; room_is_mainline: boolean;
      room_other_member_names: string[] | null; room_agent_count: string;
      title: string | null; created_at: string; last_message_at: string | null;
      last_message_role: string | null; last_message_preview: string | null; message_count: string;
      last_message_metadata: Record<string, unknown> | null;
      audience_restricted: boolean; audience_other_member_names: string[] | null;
    }>>(
      listPageSql({
        list: `SELECT s.id, s.room_id, room.title AS room_title, room.is_mainline AS room_is_mainline,
                      s.title, s.created_at,
                      last.created_at AS last_message_at, last.role AS last_message_role,
                      left(last.content, 160) AS last_message_preview,
                      last.metadata AS last_message_metadata,
                      COALESCE(last.created_at, s.created_at) AS sort_at
                 ${fromRooms}
                 LEFT JOIN LATERAL (
                   SELECT m.created_at, m.role, m.content,
                          jsonb_build_object('status', m.metadata_json->>'status', 'error_code', m.metadata_json->>'error_code',
                            'attention_kind', m.metadata_json->>'attention_kind', '${RUN_NOTICE_KEY}', m.metadata_json->>'${RUN_NOTICE_KEY}') AS metadata
                     ${latestMessage}
                 ) last ON true
                 ${visible} AND s.project_id = $3`,
        order: "sort_at DESC, id DESC",
        versionKeys: ["id", "sort_at"],
        limit: "$4",
        offset: "$5",
        pageColumns: `${conversationAudienceColumnsSql("s", "$2")},
              roster.other_member_names AS room_other_member_names,
              roster.agent_count AS room_agent_count,
              counted.total::text AS message_count`,
        pageJoins: `
         LEFT JOIN sessions s ON s.space_id = $1 AND s.id = list_page.id
         LEFT JOIN rooms room ON room.space_id = s.space_id AND room.id = s.room_id
         LEFT JOIN LATERAL (
           SELECT count(*) AS total FROM messages m
            WHERE m.space_id = s.space_id AND m.session_id = s.id
              AND ${visibleRoomTranscriptSql({ alias: "m", spaceParam: "s.space_id", sessionParam: "s.id" })}
         ) counted ON true
         LEFT JOIN LATERAL (${ROOM_AUDIENCE_SQL}) roster ON true`,
      }),
      [...params, input.limit, input.offset],
    )).rows);
    // A Room with no conversation is invisible to a query over conversations,
    // and a Room is only reachable through one — so opening a limited Room and
    // leaving before saying anything would have no way back. Same membership
    // join, so this reveals no Room the list would not have.
    const emptyRooms = await this.pool.query<{
      room_id: string; room_is_mainline: boolean;
      other_member_names: string[] | null; agent_count: string;
    }>(
      `SELECT room.id AS room_id, room.is_mainline AS room_is_mainline,
              roster.other_member_names, roster.agent_count
         FROM rooms room
         JOIN room_user_members member
           ON member.room_id = room.id AND member.space_id = room.space_id
          AND member.user_id = $2 AND member.status = 'active'
         LEFT JOIN LATERAL (${ROOM_AUDIENCE_SQL}) roster ON true
        WHERE room.space_id = $1 AND room.project_id = $3 AND room.status = 'active'
          -- Any conversation at all, not only an active one: a Room whose
          -- threads were archived has been spoken in, and calling it "nothing
          -- said yet" would be false.
          AND NOT EXISTS (
            SELECT 1 FROM sessions s
             WHERE s.space_id = room.space_id AND s.room_id = room.id
               AND ${roomConversationAudienceSql("s.space_id", "s.id", "$2")}
          )
        ORDER BY room.is_mainline DESC, room.updated_at DESC, room.id DESC`,
      params,
    );

    return {
      // Field by field, so no list-level column (version, total, sort key) reaches an item.
      items: listed.rows.map(row => {
        const notice = runNotice({ role: row.last_message_role ?? undefined, content: row.last_message_preview ?? "", metadata_json: row.last_message_metadata });
        return {
        id: row.id,
        room_id: row.room_id,
        room_title: row.room_title,
        room_is_mainline: row.room_is_mainline,
        room_other_member_names: row.room_other_member_names ?? [],
        room_agent_count: Number(row.room_agent_count),
        title: row.title,
        created_at: dateIso(row.created_at)!,
        last_message_at: dateIso(row.last_message_at),
        last_message_role: row.last_message_role,
        last_message_preview: notice ? null : row.last_message_preview,
        last_message_notice: notice && { kind: notice.kind, error_code: notice.error_code },
        message_count: Number(row.message_count),
        audience: audienceOut(row),
        };
      }),
      empty_rooms: emptyRooms.rows.map((row) => ({
        room_id: row.room_id,
        room_is_mainline: row.room_is_mainline,
        room_other_member_names: row.other_member_names ?? [],
        room_agent_count: Number(row.agent_count),
      })),
      total: listed.total,
      limit: input.limit,
      offset: input.offset,
      viewer_can_write: viewerCanWrite,
      list_version: listed.list_version,
    };
  }

  removeUser(identity: RoomIdentity, roomId: string, userId: string) {
    return this.rosterService().removeUser(identity, roomId, userId);
  }

  transferOwner(identity: RoomIdentity, roomId: string, userId: string) {
    return this.rosterService().transferOwner(identity, roomId, userId);
  }

  claimOwner(identity: RoomIdentity, roomId: string) {
    return this.rosterService().claimOwner(identity, roomId);
  }

  /**
   * One Room's detail. With `attribution`, the audience's user ids come too
   * (`other_member_ids`, in the order of their names): what a released detail
   * attributes the names to (`rooms.get`). They are not part of `RoomDetail`.
   */
  async getRoom(identity: RoomIdentity, roomId: string): Promise<RoomDetail>;
  async getRoom(identity: RoomIdentity, roomId: string, options: { attribution: true }): Promise<RoomDetail & { other_member_ids: string[] }>;
  async getRoom(identity: RoomIdentity, roomId: string, options: { attribution?: boolean } = {}): Promise<RoomDetail> {
    // The membership gate, roster, writer flag and audience share one snapshot.
    return withReadSnapshot(this.pool, async tx => {
      const repository = new PgRoomRepository(tx);
      const room = await requireRoom(repository, identity, roomId);
      const { other_member_ids: ids, ...audience } = await repository.audienceForViewer(identity.spaceId, room.id, identity.userId);
      return {
        room:publicRoom(room),
        user_members: await repository.listUserMembers(identity.spaceId, room.id),
        agent_members: await repository.listAgentMembers(identity.spaceId, room.id, identity.userId),
        // What every roster mutation is gated on, so the page can show only the
        // controls the server will accept.
        viewer_can_write: await canWriteProject(tx, identity.spaceId, room.project_id, identity.userId),
        ...audience,
        ...(options.attribution ? { other_member_ids: ids } : {}),
      };
    });
  }

  async listConversations(identity: RoomIdentity, roomId: string, input: {
    limit: number;
    offset: number;
    archived?: boolean;
    knownRevision?: string;
    status?: RoomConversationListStatus;
  }) {
    const status = input.status ?? (input.archived ? "archived" : "active");
    const read = async (db: Queryable, snapshotPool?: Queryable) => {
      const repository = new PgRoomRepository(db);
      const room = await requireRoom(repository, identity, roomId);
      // The recycle bin is shown only to someone who could delete or restore here.
      if (status === "deleted") {
        await assertProjectWriter(db, identity.spaceId, room.project_id, identity.userId, { allowArchived: true });
      }
      const result = await repository.listConversations({
        space_id: identity.spaceId,
        room_id: roomId,
        viewer_user_id: identity.userId,
        limit: input.limit,
        offset: input.offset,
        status,
        knownRevision: input.knownRevision,
      }, snapshotPool);
      return { ...result, limit: input.limit, offset: input.offset };
    };
    // Only a transaction we open can publish a reusable stamp: an existing
    // caller transaction may still roll back its own writes.
    if (input.knownRevision !== undefined && "connect" in this.pool && !("release" in this.pool)) {
      return withQueryableTransaction(this.pool, async db => {
        await db.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
        return read(db, this.pool);
      });
    }
    return read(this.pool);
  }

  /**
   * The personal Assistant model's page of a Room's active conversations (`rooms.conversations`): behind the same Room
   * gate as `listConversations` (`requireRoom`: an active Room on the viewer's active roster whose Project they read) and
   * the same audience predicate, each conversation as its own record in creation order
   * (`PgRoomRepository.listConversationRecords`). Read in the caller's snapshot; no revision, no total.
   */
  async listConversationRecords(identity: RoomIdentity, roomId: string, input: { limit: number; offset: number }) {
    const repository = new PgRoomRepository(this.pool);
    await requireRoom(repository, identity, roomId);
    const items = await repository.listConversationRecords({
      space_id: identity.spaceId, room_id: roomId, viewer_user_id: identity.userId, limit: input.limit, offset: input.offset,
    });
    return { items, limit: input.limit, offset: input.offset };
  }

  /**
   * Open a visible Conversation draft for preflight configuration. A draft is
   * created only after the user presses the setup action; it is never created
   * while merely opening a Project or switching Rooms. The execution context
   * service owns the subsequent Host/CLI/Primary initialization.
   */
  /**
   * Opens a Room conversation for explicit execution setup. By default the
   * person's newest unused set-up draft of the Room is reused rather than
   * duplicated; `reuseOpenDraft: false` (a person explicitly starting a new
   * conversation) always creates one, so choices made for it never land in
   * an older empty conversation. Access is the same either way.
   */
  async createConversationDraft(identity: RoomIdentity, roomId: string, options: { reuseOpenDraft?: boolean } = {}) {
    // Provisioning the Room manager remains lazy, but this explicit setup
    // action is the point at which the Project Agent becomes visible to the
    // preflight. Keep the expensive preparation outside the transaction, just
    // as the send path does, and enforce membership again under the Room lock.
    const preparation = await this.prepareManagerIfMissing(identity, roomId);
    return withQueryableTransaction(this.pool, async (client) => {
      const rooms = new PgRoomRepository(client);
      const room = await requireRoom(rooms, identity, roomId, true);
      if (preparation) await this.ensureRoomManager(client, rooms, room, identity, preparation);
      const sessions = new PgSessionRepository(client);
      if (options.reuseOpenDraft !== false) {
        const existing = await sessions.findOpenRoomDraft({ space_id: identity.spaceId, room_id: room.id, viewer_user_id: identity.userId });
        if (existing) return existing;
      }
      return sessions.createRoomConversation({
        space_id: identity.spaceId,
        room_id: room.id,
        project_id: room.project_id,
        // The Room's Folder is not a Conversation Primary. A managed Primary
        // must never inherit it and silently change the execution directory.
        project_folder_id: null,
        title: "New conversation",
        metadata: { execution_setup_started: true },
      });
    });
  }

  async setConversationArchived(identity: RoomIdentity, roomId: string, sessionId: string, archive: boolean) {
    return withQueryableTransaction(this.pool, async (client) => {
      await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      const rooms = new PgRoomRepository(client);
      const visible = await requireRoom(rooms, identity, roomId);
      await assertProjectWriter(client, identity.spaceId, visible.project_id, identity.userId);
      await lockActiveProjectForMutation(client, identity.spaceId, visible.project_id);
      await assertProjectWriterForMutation(client, identity.spaceId, visible.project_id, identity.userId);
      await requireRoom(rooms, identity, roomId, true);
      await new PgConversationRuntimeSessionRepository(client).lockConversation(identity.spaceId, sessionId);
      await requireConversationAudience(rooms, identity, sessionId, "Room conversation not found");
      const result = await rooms.setConversationArchived(identity.spaceId, roomId, sessionId, archive);
      if (result === "missing") throw new HttpError(404, "Room conversation not found");
      if (result === "busy") throw new RoomMutationError(409, "Finish running or queued work and pause scheduled Gmail digests before archiving");
    });
  }

  /** Return a conversation from the recycle bin to the list it was deleted from. */
  async restoreDeletedConversation(identity: RoomIdentity, roomId: string, sessionId: string) {
    return withQueryableTransaction(this.pool, async (client) => {
      await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      const rooms = new PgRoomRepository(client);
      const visible = await requireRoom(rooms, identity, roomId);
      await assertProjectWriter(client, identity.spaceId, visible.project_id, identity.userId);
      await lockActiveProjectForMutation(client, identity.spaceId, visible.project_id);
      await assertProjectWriterForMutation(client, identity.spaceId, visible.project_id, identity.userId);
      await requireRoom(rooms, identity, roomId, true);
      await new PgConversationRuntimeSessionRepository(client).lockConversation(identity.spaceId, sessionId);
      await requireConversationAudience(rooms, identity, sessionId, "Deleted Room conversation not found");
      const result = await restoreConversationFromTrash(client, identity.spaceId, roomId, sessionId);
      if (result === "missing") throw new HttpError(404, "Deleted Room conversation not found");
      if (result === "expired") throw new RoomMutationError(409, "This conversation is past its restore window and is being permanently removed");
    });
  }

  async deleteEmptyConversation(identity: RoomIdentity, roomId: string, sessionId: string) {
    return this.deleteConversation(identity, roomId, sessionId, true);
  }

  async deleteConversation(identity: RoomIdentity, roomId: string, sessionId: string, emptyOnly = false) {
    return withQueryableTransaction(this.pool, async (client) => {
      await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      const rooms = new PgRoomRepository(client);
      const visible = await requireRoom(rooms, identity, roomId);
      await assertProjectWriter(client, identity.spaceId, visible.project_id, identity.userId);
      await lockActiveProjectForMutation(client, identity.spaceId, visible.project_id);
      await assertProjectWriterForMutation(client, identity.spaceId, visible.project_id, identity.userId);
      await requireRoom(rooms, identity, roomId, true);
      await new PgConversationRuntimeSessionRepository(client).lockConversation(identity.spaceId, sessionId);
      if (emptyOnly) {
        await requireConversation(rooms, identity, roomId, sessionId);
        if (!await rooms.deleteEmptyConversation(identity.spaceId, roomId, sessionId)) {
          throw new RoomMutationError(409, "Only an unused Room conversation can be deleted");
        }
        return;
      }
      await requireConversationAudience(rooms, identity, sessionId, "Room conversation not found");
      const result = await rooms.deleteConversation(identity.spaceId, roomId, sessionId);
      if (result === "missing") throw new HttpError(404, "Room conversation not found");
      if (result === "busy") throw new RoomMutationError(409, "Finish running or queued work and pause scheduled Gmail digests before deleting");
    });
  }

  /**
   * The personal Assistant model's page of one conversation's transcript (`rooms.conversation_messages`): the same
   * Room and conversation gates and refusals as `listMessages`, then its page chosen among the messages the model may
   * be given alone (`listModelRoomMessages`).
   */
  async listModelMessages(
    identity: RoomIdentity, roomId: string, sessionId: string,
    page: { limit: number; offset: number; message_id?: string }, text: RoomMessageTextWindow,
  ) {
    const roomRepository = new PgRoomRepository(this.pool);
    await requireRoom(roomRepository, identity, roomId);
    const conversation = await requireConversation(roomRepository, identity, roomId, sessionId);
    // The transcript as the browser's page reads it (`listRoomMessages`): nothing of a conversation it would not list.
    const readable = await new PgSessionRepository(this.pool).getRoomConversation(identity.spaceId, identity.userId, sessionId, roomId);
    const items = readable
      ? await listModelRoomMessages(this.pool, identity.spaceId, { id: conversation.id, room_id: roomId }, page, text)
      : [];
    return { items, limit: page.limit, offset: page.message_id ? 0 : page.offset };
  }

  async listMessages(
    identity: RoomIdentity,
    roomId: string,
    sessionId: string,
    input: { limit: number; offset: number; message_id?: string },
  ) {
    const roomRepository = new PgRoomRepository(this.pool);
    await requireRoom(roomRepository, identity, roomId);
    const conversation = await requireConversation(roomRepository, identity, roomId, sessionId);
    const sessions = new PgSessionRepository(this.pool);
    const chair = await roomRepository.conversationChair(identity.spaceId, sessionId);
    const execution = new PgConversationExecutionContextRepository(this.pool);
    const target = { id: sessionId, space_id: identity.spaceId, room_id: roomId, project_id: conversation.project_id ?? null, project_folder_id: conversation.project_folder_id ?? null };
    const available = chair && (await execution.listConversationParticipantAgentIds(target)).includes(chair)
      && await execution.canAgentParticipate(target, chair, identity.userId);
    const messages = input.message_id
      ? await sessions.roomMessageById(identity.spaceId, identity.userId, roomId, sessionId, input.message_id).then(message => message ? [message] : [])
      : await sessions.listRoomMessages(
        identity.spaceId,
        identity.userId,
        roomId,
        sessionId,
        input.limit,
        input.offset,
      );
    const runs = new PgRunRepository(this.pool);
    return {
      items: messages ?? [],
      // Which replies and announced Runs are delegated work, so that the page is first drawn the way it stays.
      ...(!input.message_id && { delegated_runs: await runs.listDelegatedRunLinks(identity.spaceId, identity.userId, runsNamedBy(messages ?? [])) }),
      ...(!input.message_id && input.offset === 0 && {
        active_run_ids: await runs.listActiveRoomRunIds(
          identity.spaceId, identity.userId, roomId, sessionId,
        ),
      }),
      // What people said while the turn was taken, not yet posted.
      queued: await listQueuedRoomMessages(this.pool, identity.spaceId, sessionId, identity.userId),
      task_group_ids: await roomRepository.listConversationTaskGroupIds(
        identity.spaceId,
        roomId,
        sessionId,
      ),
      conversation: chair ? { ...conversation, chair_agent_id: available ? chair : null, chair_unavailable: !available } : conversation,
      limit: input.limit,
      offset: input.offset,
    };
  }

  /** Speak in an explicitly-created, initialized Conversation in a Room. */
  async sendMessage(identity: RoomIdentity, roomId: string, sessionId: string, input: RoomSendInput) {
    return withQueryableTransaction(this.pool, async (client) => {
      if (input.discussion_id) await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      return this.sendInTransaction(client, identity, roomId, sessionId, input);
    });
  }

  /**
   * A person's message that waits for a taken turn instead of being refused
   * (`modules/rooms.md`, "A person's message during a turn"): posted now when the turn is free, otherwise queued and
   * posted at the next turn boundary. A message with input parts is never
   * queued — its parts are claimed at send — and gets that same refusal.
   */
  async sendOrQueueMessage(identity: RoomIdentity, roomId: string, sessionId: string, input: RoomSendInput) {
    if (input.input_parts?.length) return this.sendMessage(identity, roomId, sessionId, input);
    return withQueryableTransaction(this.pool, async (client) => {
      // Taken before the send, as a release and a discussion's advance take
      // it: a message never slips in between a refusal and its queueing, nor
      // ahead of one already waiting.
      await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      const enqueue = async () => ({
        queued: await enqueueRoomMessage(client, {
          spaceId: identity.spaceId,
          roomId,
          sessionId,
          userId: identity.userId,
          content: input.content.trim(),
          request: {
            routing_mode: input.routing_mode ?? "direct",
            recipient_segments: input.recipient_segments ?? null,
            coordination_target_agent_ids: input.coordination_target_agent_ids ?? null,
            focus_refs: input.focus_refs ?? null,
            backends: input.backends ?? [],
            discussion_id: input.discussion_id ?? null,
            ...(input.text_origin ? { text_origin: input.text_origin } : {}),
          },
        }),
      });
      if (await hasQueuedRoomMessage(client, identity.spaceId, sessionId)) {
        const rooms = new PgRoomRepository(client);
        await requireRoom(rooms, identity, roomId, true);
        await requireConversation(rooms, identity, roomId, sessionId);
        return enqueue();
      }
      await client.query("SAVEPOINT room_send");
      try {
        return await this.sendInTransaction(client, identity, roomId, sessionId, input);
      } catch (error) {
        if (!isTurnTaken(error)) throw error;
        await client.query("ROLLBACK TO SAVEPOINT room_send");
        return enqueue();
      }
    });
  }

  /**
   * An ordinary send that adds to the one active Run its route reaches
   * (`modules/rooms.md`, "Ordinary send into an active turn"). With `auto`,
   * null when no Run can take it now, or messages are already waiting for the
   * turn (one never overtakes them): the caller then sends or queues it as
   * before. A Run the person chose (`{ run_id }`) is never answered by an
   * ordinary send: any of those cases refuses it instead, recording nothing.
   */
  async sendIntoActiveRun(identity: RoomIdentity, roomId: string, sessionId: string, input: RoomSendInput & { live_target: RoomLiveTarget }): Promise<RoomLiveInputReceipt | null> {
    const target = input.live_target;
    const explicit = typeof target === "object";
    return withQueryableTransaction(this.pool, async (client) => {
      await lockRoomConversationQueue(client, identity.spaceId, sessionId);
      // An idle conversation cannot deliver live input. Skip its wider
      // authority locks and let ordinary turn admission check its own scope.
      if (!explicit && !await hasPotentialRoomLiveInput(client, identity.spaceId, sessionId)) return null;
      const rooms = new PgRoomRepository(client);
      const visible = await requireRoom(rooms, identity, roomId);
      await lockProjectAudience(client, identity.spaceId, visible.project_id);
      await rooms.lockRoomForTurn(identity.spaceId, roomId);
      const room = await requireRoom(rooms, identity, roomId);
      const conversation = await requireConversation(rooms, identity, roomId, sessionId);
      const ordinary = () => { if (explicit) throw liveTargetUnavailable(); return null; };
      if (await hasQueuedRoomMessage(client, identity.spaceId, conversation.id)) return ordinary();
      const members = (await rooms.listAgentMembers(identity.spaceId, room.id, identity.userId)).filter(member => member.status === "active");
      const chair = await rooms.conversationChair(identity.spaceId, sessionId);
      const agentId = liveInputRecipient(input, chair ?? members.find(member => member.role === "manager")?.agent_id ?? null);
      const targetSession = { id: sessionId, space_id: identity.spaceId, room_id: roomId, project_id: room.project_id, project_folder_id: room.project_folder_id };
      const execution = new PgConversationExecutionContextRepository(client);
      if (!agentId || !(await execution.listConversationParticipantAgentIds(targetSession)).includes(agentId)
        || !await execution.canAgentParticipate(targetSession, agentId, identity.userId)) return ordinary();
      if (!agentId || !members.some(member => member.agent_id === agentId)) return ordinary();
      await client.query("SAVEPOINT room_live_input");
      try {
        return await recordRoomLiveInput(client, this.config, identity, {
          roomId: room.id, sessionId: conversation.id, agentId, target: input.live_target, content: input.content.trim(),
        });
      } catch (error) {
        // The live channel refused before recording anything: an ordinary send follows, unless the person chose this Run.
        if (!(error instanceof LiveInputRefusal)) throw error;
        await client.query("ROLLBACK TO SAVEPOINT room_live_input");
        if (typeof target === "object") {
          const candidates = await roomLiveInputCandidates(client, identity, room.id, conversation.id, agentId);
          throw liveTargetUnavailable(candidates.filter(candidate => candidate.run_id !== target.run_id));
        }
        return null;
      }
    });
  }

  private async sendInTransaction(client: Queryable, identity: RoomIdentity, roomId: string, sessionId: string, input: RoomSendInput) {
    const rooms = new PgRoomRepository(client);
    // claimTurn serializes one conversation. Joining a discussion still takes the writer lock.
    const room = await requireRoom(rooms, identity, roomId, input.discussion_id ? true : "send");
    const conversation = await requireConversation(rooms, identity, roomId, sessionId);
    const dispatched = await this.dispatchRoomMessage(client, rooms, room, identity, conversation.id, {
      content: input.content.trim(),
      input_parts: input.input_parts ?? [],
      focus_refs: input.focus_refs ?? null,
      routing_mode: input.routing_mode ?? "direct",
      recipient_segments: input.recipient_segments ?? null,
      coordination_target_agent_ids: input.coordination_target_agent_ids ?? null,
      backends: input.backends ?? [],
      kind: "user",
      defer_room_resume: true,
      discussion_intent: input.discussion_id ? "join" : "separate",
      text_origin: input.text_origin,
    });
    if (!input.discussion_id) return dispatched;
    const wave = await joinPostedRoomMessage(client, identity, roomId, conversation.id, input.discussion_id, dispatched);
    return { ...dispatched, message: {
      ...dispatched.message, discussion_id: input.discussion_id,
      metadata_json: { ...dispatched.message.metadata_json, wave },
    } };
  }

  /**
   * A person's message, inside a transaction the caller owns: the discussion
   * service opens a discussion with the topic as the person's message and
   * stamps it in the same transaction.
   */
  async sendMessageInTransaction(client: Queryable, identity: RoomIdentity, roomId: string, sessionId: string, input: {
    content: string;
    private_excerpt?: true;
    external_input?: true;
    /** A queued person's send's declared text origin (`RoomMessageQueue`); no other caller passes one. */
    text_origin?: RoomMessageTextOrigin;
    wechat_reply?: true;
    wechat_model_alternatives?: string[];
    discussion_id?: string | null;
    discussion_intent?: "join" | "separate";
    recipient_segments: AgentGroupMessageRecipientSegment[] | null;
    routing_mode?: "direct" | "agent_coordination";
    coordination_target_agent_ids?: string[] | null;
    focus_refs?: Array<{ type: "task"; id: string }> | null;
    backends?: Array<{ agent_id: string; runtime_profile_id: string; session_config?: RuntimeSessionConfigSelection[] }>;
  }) {
    const rooms = new PgRoomRepository(client);
    const room = await requireRoom(rooms, identity, roomId, true);
    const conversation = await requireConversation(rooms, identity, roomId, sessionId);
    const dispatched = await this.dispatchRoomMessage(client, rooms, room, identity, conversation.id, {
      content: input.external_input ? input.content : input.content.trim(),
      input_parts: [],
      focus_refs: input.focus_refs ?? null,
      routing_mode: input.routing_mode ?? "direct",
      recipient_segments: input.recipient_segments,
      coordination_target_agent_ids: input.coordination_target_agent_ids ?? null,
      backends: input.backends ?? [],
      kind: "user",
      private_excerpt: input.private_excerpt,
      external_input: input.external_input,
      wechat_reply: input.wechat_reply,
      wechat_model_alternatives: input.wechat_model_alternatives,
      discussion_intent: input.discussion_intent ?? (input.discussion_id ? "join" : "separate"),
      text_origin: input.text_origin,
    });
    if (!input.discussion_id) return dispatched;
    const wave = await joinPostedRoomMessage(client, identity, roomId, conversation.id, input.discussion_id, dispatched);
    return { ...dispatched, message: {
      ...dispatched.message, discussion_id: input.discussion_id,
      metadata_json: { ...dispatched.message.metadata_json, wave },
    } };
  }

  async withdrawQueuedMessage(identity: RoomIdentity, roomId: string, sessionId: string, queuedId: string) {
    return withdrawQueuedRoomMessage(this.pool, identity, roomId, sessionId, queuedId);
  }

  async retryMessage(identity: RoomIdentity, roomId: string, sessionId: string, input: {
    run_id: string;
  }) {
    return withQueryableTransaction(this.pool, async (client) => {
      const rooms = new PgRoomRepository(client);
      const room = await requireRoom(rooms, identity, roomId, true);
      const conversation = await requireConversation(rooms, identity, roomId, sessionId);
      const runs = new PgRunRepository(client);
      const original = await runs.getVisibleRun(identity.spaceId, identity.userId, input.run_id);
      if (!original || original.session_id !== conversation.id || !original.run_group_id) {
        throw new HttpError(404, "The failed Run is not available in this Room conversation");
      }
      // Only a Run whose execution failed runs again: a succeeded or degraded one carried its
      // instruction out, also when its reply could not be published (the direct-chat rule too).
      if (original.status === "succeeded" || original.status === "degraded") {
        throw new RoomMutationError(409, COMPLETED_TURN_NOT_RETRIED);
      }
      if (original.status !== "failed") {
        throw new RoomMutationError(409, "Only a failed conversation turn can be retried");
      }
      const sessions = new PgSessionRepository(client);
      const originalMessage = await sessions.roomMessageByRunId(
        identity.spaceId,
        identity.userId,
        roomId,
        conversation.id,
        original.id,
      );
      if (!originalMessage || originalMessage.role !== "user") {
        throw new RoomMutationError(409, "The failed Run has no persisted Room input to retry");
      }
      // Transport replay is the operation core's; a second retry of a replaced Run stays a conflict.
      const metadata = objectValue(originalMessage.metadata_json);
      const alreadySupersededRunIds = new Set(stringArray(metadata.retry_superseded_run_ids));
      if (alreadySupersededRunIds.has(original.id)) {
        throw new RoomMutationError(409, "This failed Run has already been replaced by a retry");
      }
      const originalRunIds = Array.from(new Set([
        ...stringArray(metadata.run_ids),
        ...stringArray(metadata.retry_run_ids),
        original.id,
      ])).filter(runId => !alreadySupersededRunIds.has(runId));
      const originalRuns = await Promise.all(originalRunIds.map(runId => runs.getRun(identity.spaceId, runId)));
      const completeRuns = originalRuns.filter(
        (run): run is AgentRunRecord => run?.execution_kind === "agent",
      );
      // Retry dispatches the whole turn again, so it is decided for the whole
      // turn under the Room lock: one recipient that carried its instruction
      // out (succeeded or degraded) means none of them runs again.
      if (completeRuns.length !== originalRunIds.length || completeRuns.some(run => run.session_id !== conversation.id)) {
        throw new RoomMutationError(409, "Every recipient Run in this Room turn must be failed before retry");
      }
      if (completeRuns.some(run => run.status === "succeeded" || run.status === "degraded")) {
        throw new RoomMutationError(409, ROOM_TURN_PARTLY_COMPLETED_NOT_RETRIED);
      }
      if (completeRuns.some(run => run.status !== "failed")) {
        throw new RoomMutationError(409, "Every recipient Run in this Room turn must be failed before retry");
      }
      const segments = new Map<number, AgentGroupMessageRecipientSegment>();
      const backends = new Map<string, { agent_id: string; runtime_profile_id: string; session_config?: RuntimeSessionConfigSelection[]; session_config_inherited?: boolean }>();
      for (const run of completeRuns) {
        const model = objectValue(run.model_override_json);
        const turn = objectValue(model.chat_turn);
        // A multi-recipient turn records each Run's segment under
        // room_turn_routing; a single-recipient turn has the one segment.
        const routing = objectValue(model.room_turn_routing);
        const segmentIndex = typeof routing.current_segment_index === "number" ? routing.current_segment_index : 0;
        const agentId = typeof routing.current_recipient_agent_id === "string" ? routing.current_recipient_agent_id : run.agent_id;
        const content = typeof turn.assigned_task === "string" && turn.assigned_task.trim()
          ? turn.assigned_task
          : originalMessage.content;
        const segment = segments.get(segmentIndex) ?? { recipient_agent_ids: [], content };
        if (!segment.recipient_agent_ids.includes(agentId)) segment.recipient_agent_ids.push(agentId);
        segments.set(segmentIndex, segment);
        const backend = objectValue(model.conversation_backend);
        const runtimeProfileId = typeof backend?.runtime_profile_id === "string" ? backend.runtime_profile_id : null;
        if (!runtimeProfileId) throw new RoomMutationError(409, "Retry context needs review: a Room backend is missing");
        const requestedConfig = Array.isArray(model.acp_session_config)
          ? model.acp_session_config.filter((value): value is RuntimeSessionConfigSelection => Boolean(value && typeof value === "object"))
          : [];
        const retryConfig = await retryConversationSessionConfig(run, requestedConfig,
          () => new PgConversationBackendRepository(client).sessionConfig(identity.spaceId, conversation.id, agentId));
        backends.set(agentId, { agent_id: agentId, runtime_profile_id: runtimeProfileId, ...(retryConfig.length ? { session_config: retryConfig, session_config_inherited: true } : {}) });
      }
      // A message the person handed to the manager is retried the same
      // way, with the same targets. Refuse if any no longer participates.
      const currentParticipants=new Set(await new PgConversationExecutionContextRepository(client).listConversationParticipantAgentIds({id:conversation.id,space_id:identity.spaceId,room_id:roomId,project_id:room.project_id,project_folder_id:room.project_folder_id}));
      if([...backends.keys(),...stringArray(metadata.coordination_target_agent_ids)].some(id=>!currentParticipants.has(id)))throw new RoomMutationError(409,"A previous recipient no longer participates. Restore that participant in Conversation settings or send a new message to current participants.");
      const coordinated = metadata.routing_mode === "agent_coordination";
      const dispatched = await this.dispatchRoomMessage(client, rooms, room, identity, conversation.id, {
        content: originalMessage.content,
        input_parts: [],
        routing_mode: coordinated ? "agent_coordination" : "direct",
        coordination_target_agent_ids: stringArray(metadata.coordination_target_agent_ids),
        recipient_segments: coordinated ? null : Array.from(segments.entries()).sort(([left], [right]) => left - right).map(([, segment]) => segment),
        backends: Array.from(backends.values()),
        kind: "user",
        capability_input_parts: originalMessage.input_parts ?? [],
        existing_user_message: originalMessage,
        retry_of_run_id: original.id,
      });
      for (const runId of dispatched.run_ids) {
        await sessions.appendRetryRunToUserMessage({
          space_id: identity.spaceId,
          user_id: identity.userId,
          session_id: conversation.id,
          message_id: originalMessage.id,
          run_id: runId,
        });
      }
      await sessions.markRoomRetrySuperseded({
        space_id: identity.spaceId,
        session_id: conversation.id,
        user_message_id: originalMessage.id,
        superseded_run_ids: Array.from(new Set([
          ...alreadySupersededRunIds,
          ...originalRunIds,
        ])),
        replacement_run_ids: dispatched.run_ids,
      });
      const runId = dispatched.run_ids[0];
      if (!runId) throw new HttpError(500, "Room retry created no recipient Run");
      return {
        schema_version: "conversation_retry.v1" as const,
        session_id: conversation.id,
        run_id: runId,
        run_ids: dispatched.run_ids,
        retry_of_run_id: original.id,
        user_message_id: originalMessage.id,
        status: "queued" as const,
        event_stream_url: `/api/v1/runs/${encodeURIComponent(runId)}/turn/stream`,
      };
    });
  }

  /**
   * Null when nothing needs preparing: the Room already has a manager, or the
   * caller is not on its roster and the transaction is going to refuse them
   * anyway.
   *
   * `requireRoom` inside the transaction remains what decides access — this
   * query only avoids paying for a seed load and CLI adapter discovery on
   * behalf of someone who will get a 404.
   */
  private async prepareManagerIfMissing(
    identity: RoomIdentity,
    roomId: string,
  ): Promise<ManagedAssistantPreparation | null> {
    const needed = await this.pool.query<{ one: number }>(
      `SELECT 1 AS one
         FROM rooms room
         JOIN room_user_members member
           ON member.space_id = room.space_id AND member.room_id = room.id
          AND member.user_id = $3 AND member.status = 'active'
        WHERE room.space_id = $1 AND room.id = $2 AND room.status = 'active'
          AND NOT EXISTS (
            SELECT 1 FROM room_agent_members manager
             WHERE manager.space_id = room.space_id AND manager.room_id = room.id
               AND manager.role = 'manager' AND manager.status = 'active'
          )
        LIMIT 1`,
      [identity.spaceId, roomId, identity.userId],
    );
    if (!needed.rows[0]) return null;
    return roomDispatchRuntime(this.config).prepareManager(this.pool, identity);
  }

  /** Attach references to a Conversation after explicit draft setup. */
  async attachConversationReferences(
    identity: RoomIdentity,
    roomId: string,
    sessionId: string,
    input: { references: ThreadReferencePick[]; confirm_disclosure?: boolean | readonly string[] },
  ) {
    return withQueryableTransaction(this.pool, async (client) => {
      const rooms = new PgRoomRepository(client);
      const room = await requireRoom(rooms, identity, roomId, true);
      await requireConversation(rooms, identity, roomId, sessionId);
      const attached = await this.references.attach(client, room, identity, sessionId, input);
      // Read back on the transaction's own client. `listMessages` builds its
      // repositories from the pool, so it would neither see these uncommitted
      // rows nor be safe to call while holding a connection.
      const messages = await new PgSessionRepository(client).listRoomMessages(
        identity.spaceId, identity.userId, roomId, sessionId, 50, 0,
      );
      const conversation = await rooms.getConversation(identity.spaceId, roomId, sessionId, identity.userId);
      return {
        items: messages ?? [],
        task_group_ids: await rooms.listConversationTaskGroupIds(identity.spaceId, roomId, sessionId),
        conversation,
        limit: 50,
        offset: 0,
        attached,
      };
    });
  }


  private async ensureRoomManager(
    client: Queryable,
    rooms: PgRoomRepository,
    room: RoomRecord,
    identity: RoomIdentity,
    preparation: ManagedAssistantPreparation,
  ): Promise<void> {
    // Re-read under the Room lock: another draft action may have provisioned
    // one between the pre-transaction check and here.
    const members = await rooms.listAgentMembers(identity.spaceId, room.id, identity.userId);
    if (members.some((member) => member.role === "manager")) return;
    // The Room's Project, so each Project talks to its own instance.
    const assistant = await roomDispatchRuntime(this.config).ensureManager(
      client, this.pool, identity, preparation, room.project_id,
    );
    await rooms.addAgentMember({
      space_id: identity.spaceId,
      room_id: room.id,
      agent_id: assistant.id,
      role: "manager",
    });
  }

  async continueAfterProposal(identity: RoomIdentity, roomId: string, sessionId: string, input: {
    proposal_id: string;
    backends?: Array<{
      agent_id: string;
      runtime_profile_id: string;
      session_config?: RuntimeSessionConfigSelection[];
    }>;
  }, readProposal: typeof readVisibleProposal) {
    return withQueryableTransaction(this.pool, async (client) => {
      const rooms = new PgRoomRepository(client);
      const room = await requireRoom(rooms, identity, roomId, true);
      const conversation = await requireConversation(rooms, identity, roomId, sessionId);
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        [`room-proposal-continuation:${identity.spaceId}:${sessionId}:${input.proposal_id}`],
      );
      const proposal = await readProposal(
        client,
        identity.spaceId,
        identity.userId,
        input.proposal_id,
      );
      if (!proposal || proposal.project_id !== room.project_id) {
        throw new HttpError(404, "Proposal not found for this Room's Project");
      }
      if (proposal.status !== "accepted" && proposal.status !== "rejected") {
        throw new RoomMutationError(409, "Proposal must be accepted or rejected before continuing");
      }
      if (!proposal.created_by_run_id) {
        throw new RoomMutationError(409, "Proposal is not attached to this Room conversation");
      }
      const sourceRun = await client.query<{ present: boolean }>(
        `SELECT true AS present FROM runs
          WHERE id = $1 AND space_id = $2 AND session_id = $3`,
        [proposal.created_by_run_id, identity.spaceId, sessionId],
      );
      if (!sourceRun.rows[0]?.present) {
        throw new RoomMutationError(409, "Proposal belongs to a different conversation");
      }

      const sessions = new PgSessionRepository(client);
      const prior = await sessions.findRoomProposalContinuation(
        identity.spaceId,
        identity.userId,
        roomId,
        sessionId,
        proposal.id,
      );
      if (prior) {
        const priorMetadata = objectValue(prior.metadata_json);
        const priorRunIds = stringArray(priorMetadata.run_ids);
        const priorGroupId = typeof priorMetadata.task_group_id === "string"
          ? priorMetadata.task_group_id
          : null;
        if (!priorGroupId || priorRunIds.length === 0) {
          throw new RoomMutationError(409, "The existing Proposal continuation is incomplete");
        }
        const priorRuns = await client.query<{ id: string; status: string }>(
          `SELECT id,status FROM runs WHERE space_id=$1 AND id=ANY($2::varchar[])`,
          [identity.spaceId, priorRunIds],
        );
        const retryable = priorRuns.rows.length === priorRunIds.length
          && priorRuns.rows.every(run => run.status === "failed" || run.status === "cancelled");
        if (!retryable) {
          return {
            message: prior,
            conversation,
            task_group_ids: [priorGroupId],
            run_ids: priorRunIds,
          };
        }
      }

      const continuation = await proposalContinuations(this.config).resolve(client, {
        id: proposal.id,
        space_id: identity.spaceId,
        project_id: proposal.project_id,
        proposal_type: proposal.proposal_type,
        status: proposal.status,
        proposed_title: proposal.proposed_title,
        payload_json: proposal.payload_json,
        created_by_run_id: proposal.created_by_run_id,
      });

      return this.dispatchRoomMessage(client, rooms, room, identity, sessionId, {
        content: continuation.instruction,
        routing_mode: "direct",
        recipient_segments: null,
        backends: input.backends ?? [],
        kind: "proposal_continuation",
        proposal: {
          id: proposal.id,
          status: proposal.status,
          type: proposal.proposal_type,
        },
        continuation: { directive: continuation.directive, context: continuation.context },
        existing_internal_message: prior ?? undefined,
      });
    });
  }

  /**
   * The domain-completion-event sibling of `continueAfterProposal`. Takes an
   * already-open transaction `client` rather than opening its own: the
   * caller is always a domain reconciler (e.g.
   * `AgentGroupRunLifecycleProjector`) already inside a transaction that
   * commits the completion this continuation is reporting on, and this must
   * share that transaction rather than risk a second, independently
   * committed one going out of sync with it. Callers that want this
   * non-fatal to their own transaction (most should) wrap the call in a
   * `SAVEPOINT`.
   */
  async continueAfterDomainEventInTransaction(
    client: Queryable,
    identity: RoomIdentity,
    roomId: string,
    sessionId: string,
    event: {
      kind: string;
      key: string;
      payload?: Record<string, unknown>;
      /**
       * The Run whose outcome this reports on, and whether this turn still
       * falls inside the budget that Run's turn was given. Required, so every
       * caller says where the turn's authority comes from: a continuation is
       * never a person's new instruction (`ContinuationCause`).
       */
      cause: ContinuationCause;
      /** Addressed Agents and what each is told; the Manager alone when absent. */
      recipient_segments?: AgentGroupMessageRecipientSegment[] | null;
      /** The discussion wave (or closing turn) this continuation is part of. */
      discussion?: RoomDispatchDiscussion | null;
      /** The delegation budget left in the turn's container. */
      delegation_budget?: RoomDelegationBudget | null;
    },
  ) {
    const rooms = new PgRoomRepository(client);
    const room = await requireRoom(rooms, identity, roomId, true);
    await requireConversation(rooms, identity, roomId, sessionId);
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
      [`room-event-continuation:${identity.spaceId}:${sessionId}:${event.kind}:${event.key}`],
    );
    const sessions = new PgSessionRepository(client);
    const prior = await sessions.findRoomEventContinuation(
      identity.spaceId,
      identity.userId,
      roomId,
      sessionId,
      event.kind,
      event.key,
    );
    if (prior) {
      const priorMetadata = objectValue(prior.metadata_json);
      return {
        message: prior,
        task_group_ids: stringArray(priorMetadata.task_group_id ? [priorMetadata.task_group_id] : []),
        run_ids: stringArray(priorMetadata.run_ids),
      };
    }

    const continuation = await proposalContinuations(this.config).resolveEvent(client, {
      kind: event.kind,
      key: event.key,
      space_id: identity.spaceId,
      project_id: room.project_id,
      payload: event.payload ?? {},
    });

    return this.dispatchRoomMessage(client, rooms, room, identity, sessionId, {
      content: continuation.instruction,
      routing_mode: "direct",
      recipient_segments: event.recipient_segments ?? null,
      backends: [],
      kind: "domain_event_continuation",
      event: { kind: event.kind, key: event.key },
      cause: event.cause,
      continuation: { directive: continuation.directive, context: continuation.context },
      discussion: event.discussion ?? null,
      delegation_budget: event.delegation_budget ?? null,
    });
  }

  /**
   * A turn the server starts in a Room conversation (a Room or the Project mainline) on a standing setup
   * the person confirmed there — a scheduled Gmail digest (ADR 0033 phase B). It is admitted as the
   * person's own Room message would be: they must still be in this Room, the Agent must take part in the
   * conversation, its bound backend and the conversation's own Host thread are used, and the conversation
   * takes one turn at a time. The instruction is an internal message (not shown as theirs); the Run is
   * `automation`-origin with only the listed tools, and its reply is the Room's like any other. Joins the
   * caller's transaction; refusals are `HttpError`s, a busy conversation carries
   * `code: "conversation_turn_in_progress"`.
   */
  async queueUnattendedTurnInTransaction(
    client: Queryable,
    identity: RoomIdentity,
    input: { roomId: string; sessionId: string; agentId: string; message: string; event: { kind: string; key: string }; unattended: UnattendedTurn },
  ): Promise<{ run_id: string }> {
    const rooms = new PgRoomRepository(client);
    const room = await requireRoom(rooms, identity, input.roomId, true);
    await requireConversation(rooms, identity, input.roomId, input.sessionId);
    const dispatched = await this.dispatchRoomMessage(client, rooms, room, identity, input.sessionId, {
      content: input.message,
      routing_mode: "direct",
      recipient_segments: [{ recipient_agent_ids: [input.agentId], content: input.message }],
      backends: [],
      kind: "unattended",
      event: input.event,
      unattended: input.unattended,
    });
    const runId = dispatched.run_ids[0];
    if (!runId || dispatched.run_ids.length !== 1) throw new HttpError(409, "The scheduled Room turn did not start exactly one Run");
    return { run_id: runId };
  }

  private async dispatchRoomMessage(
    client: Queryable,
    rooms: PgRoomRepository,
    room: RoomRecord,
    identity: RoomIdentity,
    sessionId: string,
    input: {
      content: string;
      /**
       * The sender's declared text origin, recorded with the person's message this send writes
       * (`recordRoomMessageTextOrigin`) when it carries no input parts; a retry, a continuation or any other turn
       * records none.
       */
      text_origin?: RoomMessageTextOrigin;
      private_excerpt?: true;
      external_input?: true;
      wechat_reply?: true;
      wechat_model_alternatives?: string[];
      focus_refs?: Array<{ type: "task"; id: string }> | null;
      routing_mode: "direct" | "agent_coordination";
      recipient_segments: AgentGroupMessageRecipientSegment[] | null;
      /** Agents a coordinated message referred to; the manager arranges the work with them. */
      coordination_target_agent_ids?: string[] | null;
      backends: Array<{
        agent_id: string;
        runtime_profile_id: string;
        session_config?: RuntimeSessionConfigSelection[];
        /** Set only by the server's own retry; the request schemas are strict and cannot carry it. */
        session_config_inherited?: boolean;
      }>;
      input_parts?: ConversationInputPart[];
      /** Marks a retry so remote prompt hydration can preserve immutable inputs. */
      retry_of_run_id?: string | null;
      /** Existing message-owned parts to validate for a retry without re-claiming them. */
      capability_input_parts?: Array<{ kind: "image" | "file_reference" | "input_resource" | "skill" }>;
      prepared_input_parts?: PreparedConversationInputPart[];
      existing_user_message?: MessageOut;
      /** See `AddMessageInput.created_at`; set when references precede it. */
      created_at?: string;
      /** The discussion wave this message opens, stamped on it and on its group. */
      discussion?: RoomDispatchDiscussion | null;
      /** Saved on a human message so later Agent mentions preserve its send choice. */
      discussion_intent?: "join" | "separate";
      /** The container's remaining delegation budget; the per-turn default when absent. */
      delegation_budget?: RoomDelegationBudget | null;
    } & (
      | { kind: "user"; proposal?: never; defer_room_resume?: true }
      | {
          kind: "proposal_continuation";
          proposal: { id: string; status: "accepted" | "rejected"; type: string };
          continuation: { directive: string | null; context?: Record<string, unknown> };
          existing_internal_message?: Awaited<ReturnType<PgSessionRepository["addRoomInternalInstruction"]>>;
        }
      | {
          kind: "domain_event_continuation";
          event: { kind: string; key: string };
          cause: ContinuationCause;
          continuation: { directive: string | null; context?: Record<string, unknown> };
        }
      | {
          /** A person asked one Agent to summarize the conversation; the recipient run is a handoff-shaped turn. */
          kind: "agent_summary";
          summary_agent_id: string;
          summary?: { compact?: true; idle?: true };
        }
      | {
          /** A scheduled turn on a setup the person confirmed in this conversation (`queueUnattendedTurnInTransaction`). */
          kind: "unattended";
          event: { kind: string; key: string };
          unattended: UnattendedTurn;
        }
    ),
  ) {
      const roomId = room.id;
      const projectState = await buildRoomProjectStateContext(
        this.config,
        client,
        identity,
        room.project_id,
        input.focus_refs ?? null,
      );
      const projectStateContext = projectState.text;
      const agentMembers = await rooms.listAgentMembers(identity.spaceId, roomId, identity.userId);
      // Retry and Agent-origin work belong to the original dispatch group.
      // A later Web chair change cannot transfer that group's authority or backend.
      const sourceRun = input.retry_of_run_id ?? (input.kind === "domain_event_continuation"
        && ["agent_delegation_result", "agent_discussion_closing", "agent_mention"].includes(input.event.kind)
        ? input.cause.run_id : null);
      let chair: string | null = null;
      if (sourceRun) {
        chair = (await client.query<{ manager_agent_id: string }>(
          `SELECT g.manager_agent_id FROM runs r JOIN agent_run_groups g
             ON g.id=r.run_group_id AND g.space_id=r.space_id AND g.session_id=r.session_id
           WHERE r.space_id=$1 AND r.session_id=$2 AND r.id=$3 AND g.room_id=$4`,
          [identity.spaceId, sessionId, sourceRun, roomId],
        )).rows[0]?.manager_agent_id ?? null;
        if (!chair) throw new RoomMutationError(409, "The source conversation chair is unavailable");
      } else if (input.kind === "proposal_continuation" ||
          (input.kind === "user" && !input.wechat_reply && !input.external_input)) {
        chair = await rooms.conversationChair(identity.spaceId, sessionId);
      }
      const execution = new PgConversationExecutionContextRepository(client);
      const target = { id: sessionId, space_id: identity.spaceId, room_id: roomId,
        project_id: room.project_id, project_folder_id: room.project_folder_id };
      const participantIds = new Set(await execution.listConversationParticipantAgentIds(target));
      const participants = agentMembers.filter(member => participantIds.has(member.agent_id));
      if (chair && (!participants.some(member => member.agent_id === chair)
          || !await execution.canAgentParticipate(target, chair, identity.userId))) {
        if (input.kind !== "user" || input.routing_mode !== "direct" || !input.recipient_segments?.length) {
          throw new RoomMutationError(409, "Conversation chair unavailable. Choose another participating Agent.");
        }
        // The managed member anchors the group only. Explicit segments own delivery.
        chair = null;
      }
      const manager = participants.find(member => chair ? member.agent_id === chair : member.role === "manager");
      if (!manager) throw new RoomMutationError(409, "Room has no active manager agent");
      if (input.wechat_reply && (input.backends.length !== 1 || input.backends[0]?.agent_id !== manager.agent_id)) {
        throw new ConversationBackendError("The WeChat reply runtime no longer matches the Room manager", 409);
      }
      const activeAgentIds = new Set(participants.map((member) => member.agent_id));
      const segments = input.recipient_segments?.length
        ? input.recipient_segments
        : null;
      for (const recipient of segments?.flatMap((segment) => segment.recipient_agent_ids) ?? []) {
        if (!activeAgentIds.has(recipient)) {
          throw new RoomMutationError(422, "Room message recipients must be active Room agents and participate in this Conversation; add the Agent in Conversation settings first");
        }
      }
      const coordinationTargets = roomCoordinationTargets(input, participants, manager.agent_id);
      const content = input.content;
      if (!content && !(input.input_parts?.length) && !(input.capability_input_parts?.length)) {
        throw new RoomMutationError(422, "content or an input part is required");
      }
      let preparedInputParts = input.prepared_input_parts;
      const capabilityInputParts = input.input_parts?.length
        ? input.input_parts
        : input.capability_input_parts ?? [];
      if (input.kind === "user" && capabilityInputParts.length) {
        const backendRepository = new PgConversationBackendRepository(client, this.config);
        const recipientIds = roomRecipientIds(input, manager.agent_id);
        const requestedBackends = new Map((input.backends ?? []).map((backend) => [backend.agent_id, backend]));
        // Resolve and validate every recipient before claiming the turn or
        // inserting the Room message. A mixed-capability fan-out is rejected
        // as one unit and cannot leave a partial transcript or Run set.
        // Selected Skills: the message author's bindings govern every
        // addressed recipient, so a retry by another member re-checks the
        // original author's selection; package bytes are verified once.
        const verifiedSkills = await assertSelectedSkillsForRecipients(client, {
          space_id: identity.spaceId, project_id: room.project_id, session_id: sessionId,
          user_id: input.existing_user_message ? input.existing_user_message.user_id ?? null : identity.userId,
          setup_user_id: identity.userId,
        }, recipientIds, capabilityInputParts);
        const capabilityFailures: string[] = [];
        for (const agentId of recipientIds) {
          const selected = requestedBackends.get(agentId);
          const backend = await backendRepository.resolveBinding({
            space_id: identity.spaceId,
            user_id: identity.userId,
            session_id: sessionId,
            agent_id: agentId,
            requested: selected ? { runtime_profile_id: selected.runtime_profile_id } : null,
          });
          try {
            assertConversationInputCapabilities(capabilityInputParts, backend.prompt_capabilities);
            assertConversationInputResourceTools(capabilityInputParts, backend.runtime_key);
          } catch (error) {
            if (error instanceof ConversationInputCapabilityError) {
              const label = agentMembers.find((member) => member.agent_id === agentId)?.agent_name ?? agentId;
              capabilityFailures.push(`${label} (${agentId}): ${error.message}`);
              continue;
            }
            throw error;
          }
        }
        if (capabilityFailures.length > 0) {
          throw new RoomMutationError(422, `Conversation input is unsupported by: ${capabilityFailures.join("; ")}`);
        }
        if (input.input_parts?.length) {
          try {
            preparedInputParts = await new ConversationInputService(client, this.config).prepareMessageParts({
              spaceId: identity.spaceId,
              userId: identity.userId,
              sessionId,
              parts: input.input_parts,
              verifiedSkills,
            });
          } catch (error) {
            if (error instanceof ConversationInputError) throw roomRefusal(error.statusCode, error.message);
            throw error;
          }
        }
      }
      try {
        await new PgConversationRuntimeSessionRepository(client).claimTurn({
          space_id: identity.spaceId,
          session_id: sessionId,
          user_id: identity.userId,
        });
      } catch (error) {
        if (error instanceof ConversationTurnInProgressError) {
          throw roomRefusal(error.statusCode, error.message, { detail: error.message, code: "conversation_turn_in_progress" });
        }
        throw error;
      }
      const sessions = new PgSessionRepository(client);
      const continuationMetadata: Record<string, unknown> | null = input.kind === "proposal_continuation"
        ? {
            continuation_proposal_id: input.proposal.id,
            continuation_proposal_status: input.proposal.status,
            continuation_proposal_type: input.proposal.type,
            continuation_directive: input.continuation.directive,
            ...(input.continuation.context ? { continuation_context: input.continuation.context } : {}),
          }
        : input.kind === "domain_event_continuation"
          ? {
              continuation_event_kind: input.event.kind,
              continuation_event_key: input.event.key,
              // Recorded even when it grants nothing (over budget, unverified),
              // so the audit shows what the turn reported on.
              continuation_cause_run_id: input.cause.run_id,
              continuation_within_budget: input.cause.within_budget,
              continuation_directive: input.continuation.directive,
              ...(input.continuation.context ? { continuation_context: input.continuation.context } : {}),
            }
          : input.kind === "agent_summary"
            // The message metadata schema is strict: the Agent asked is the event's key.
            ? { continuation_event_kind: "conversation_summary", continuation_event_key: input.summary_agent_id }
            : input.kind === "unattended"
              ? { continuation_event_kind: input.event.kind, continuation_event_key: input.event.key }
              : null;
      const roomMessage = input.kind === "proposal_continuation"
        ? input.existing_internal_message ?? await sessions.addRoomInternalInstruction(
            identity.spaceId,
            identity.userId,
            roomId,
            sessionId,
            { content, metadata: { room_id: roomId, ...continuationMetadata } },
          )
        : input.kind === "domain_event_continuation" || input.kind === "agent_summary" || input.kind === "unattended"
          ? await sessions.addRoomInternalInstruction(
              identity.spaceId,
              identity.userId,
              roomId,
              sessionId,
              { content, metadata: { room_id: roomId, ...continuationMetadata } },
            )
          : input.existing_user_message ?? await sessions.addRoomUserMessage(
              identity.spaceId,
              identity.userId,
              roomId,
              sessionId,
              { content, metadata: {
                room_id: roomId,
                ...(input.private_excerpt && { shared_from: "private_assistant_excerpt" as const }),
                ...(input.discussion_intent ? { discussion_intent: input.discussion_intent } : {}),
              }, created_at: input.created_at },
            );
      if (!roomMessage) throw new HttpError(404, "Room conversation not found");
      if (input.kind === "user" && input.text_origin && !input.existing_user_message && !input.wechat_reply
        && !input.input_parts?.length && !preparedInputParts?.length) {
        await recordRoomMessageTextOrigin(client, {
          spaceId: identity.spaceId, sessionId, messageId: roomMessage.id, authorUserId: identity.userId, origin: input.text_origin,
        });
      }
      if (!input.existing_user_message && preparedInputParts && preparedInputParts.length > 0) {
        try {
          await new ConversationInputService(client, this.config).attachMessageParts({
            spaceId: identity.spaceId,
            userId: identity.userId,
            sessionId,
            messageId: roomMessage.id,
            parts: preparedInputParts,
          });
        } catch (error) {
          if (error instanceof ConversationInputError) throw roomRefusal(error.statusCode, error.message);
          throw error;
        }
      }
      // Preserve the entire reviewed message on the transcript. Only the
      // request can supply a task, title or resource-tool link, also on retry.
      const excerpt = objectValue(roomMessage.metadata_json).shared_from === "private_assistant_excerpt"
        ? readTransferMessage(content) : null;
      const requestText = excerpt?.content ?? content;
      const renamedConversation = input.kind === "user" && !input.existing_user_message
        ? await requestRoomConversationTitle(client, {
            spaceId: identity.spaceId,
            roomId,
            sessionId,
            sourceMessageId: roomMessage.id,
            sourceUserId: identity.userId,
            content: requestText,
          })
        : null;

      // Runtime and Host readiness are resolved by the Conversation execution
      // context authority inside AgentGroupRunService. It runs in this same
      // transaction, after the message insert but before any Run commits, so
      // a failed/offline/missing configuration rolls the message back too.
      // Client backends are whitelisted field-by-field; there is no silent
      // manager fallback for an initialized Conversation.
      const clientBackends = (input.backends ?? []).map((backend) => ({
        agent_id: backend.agent_id,
        runtime_profile_id: backend.runtime_profile_id,
        ...(backend.session_config?.length ? { session_config: backend.session_config } : {}),
        ...(backend.session_config?.length && backend.session_config_inherited ? { session_config_inherited: true } : {}),
      }));
      const effectiveSegments = input.recipient_segments?.length
        ? segments ? [...segments] : null
        : null;

      const groups = await roomDispatchRuntime(this.config).groups(this.pool);
      const created = await groups.createGroupInTransaction(client, identity, {
        space_id: identity.spaceId,
        title: input.kind === "user" ? firstLine(requestText) || "Conversation input" : continuationGroupTitle(input),
        goal: "",
        manager_agent_id: manager.agent_id,
        member_agent_ids: participants.map((member) => member.agent_id),
        room_id: roomId,
        session_id: sessionId,
        trigger_message_id: roomMessage.id,
        project_id: room.project_id,
        // Conversation execution context, not the Room's optional Folder,
        // owns the Primary and attached roots. Keeping this null prevents a
        // managed Primary from inheriting a Room Folder in Run creation.
        project_folder_id: null,
        // One level of delegation, with a Room-roster-scaled budget. There is
        // no concurrency budget: delegated children execute one at a time
        // because the Conversation shares one directory (lifecycle projector),
        // so a number here would describe nothing the runtime does.
        budget_json: input.delegation_budget ? { ...input.delegation_budget } :
          defaultRoomDelegationBudget(participants.filter(member => member.agent_id !== manager.agent_id).length),
      }, { allowSystemAssistant: true });
      if (input.discussion) {
        // Stamped before the recipients are dispatched, in the same
        // transaction: a Run of this group is never seen outside its
        // discussion, and the discussion never counts a wave it did not open.
        const discussions = new PgRoomDiscussionRepository(client);
        await discussions.stampGroup(identity.spaceId, created.group.id, input.discussion.id);
        await discussions.stampMessages({
          spaceId: identity.spaceId,
          sessionId,
          discussionId: input.discussion.id,
          wave: input.discussion.wave,
          messageIds: [roomMessage.id],
        });
        if (input.discussion.closing) {
          await client.query(
            `UPDATE messages SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || '{"discussion_closing": true}'::jsonb
              WHERE space_id = $1 AND id = $2`,
            [identity.spaceId, roomMessage.id],
          );
        }
      }
      const dispatched = await groups.sendRoomMessageInTransaction(client, identity, {
        space_id: identity.spaceId,
        group_id: created.group.id,
        defer_room_resume: input.kind === "user" && input.defer_room_resume,
        content: requestText,
        // A domain-event continuation is an Agent-triggered turn: admitted
        // through the subscription quota gate (`quotaGate.ts`).
        agent_origin: input.kind === "domain_event_continuation",
        // ...and the system's turn, not a person's: its authority is its
        // cause's, and only while it stays within that turn's budget. A
        // proposal continuation is a person's explicit request and stays theirs.
        trigger: input.kind === "domain_event_continuation"
          ? { origin: "continuation", cause_run_id: input.cause.within_budget ? input.cause.run_id : null }
          : input.kind === "agent_summary" && input.summary?.idle ? { origin: "automation" } : { origin: "manual" },
        // A scheduled turn's Run is `automation`-origin with only its own tools and frozen input.
        unattended: input.kind === "unattended" ? input.unattended : null,
        // Retry capability parts are read-only metadata from the original
        // message. The persisted message already owns its frozen inputs; do
        // not feed the read-model shape back through the create-input path —
        // but the retried Run still hydrates those inputs, so the turn's tool
        // surface has to be decided from them.
        input_parts: input.input_parts,
        capability_input_parts: input.capability_input_parts,
        retry_of_run_id: input.retry_of_run_id,
        routing_mode: input.routing_mode,
        recipient_segments: excerpt ? effectiveSegments?.map(segment => ({ ...segment, content: requestText })) ?? null : effectiveSegments,
        coordination_targets: coordinationTargets,
        metadata_json: {
          room_id: roomId,
          session_id: sessionId,
          room_message_id: roomMessage.id,
          // A continuation is the system talking to the Room's own Agents. It
          // is stored as a `user_instruction` row so replay sees it in order,
          // and marked with the key the Room transcript already hides by, so
          // the timeline a person reads does not show machine prose attributed
          // to them.
          ...(input.kind === "user" ? {} : { room_display: "internal" }),
          // What the route said the person was looking at, recorded because it
          // was written into the prompt. Do not leave that only in free text.
          // The only trace of an injected Task would be inside `runs.prompt`,
          // which cannot be queried back to "which Task entered which turn".
          ...(projectState.focusTaskIds.length
            ? { injected_focus_task_ids: projectState.focusTaskIds }
            : {}),
          ...(projectState.failures.length
            ? { project_context_failures: projectState.failures }
            : {}),
        },
        backends: clientBackends,
        wechat_reply: input.wechat_reply,
        external_input: input.external_input,
        wechat_model_alternatives: input.wechat_model_alternatives,
        project_state_context: projectStateContext,
        project_state_context_baseline: projectState.baseline,
        summary_agent_id: input.kind === "agent_summary" ? input.summary_agent_id : null,
        summary: input.kind === "agent_summary" ? input.summary : undefined,
      });
      const metadata = objectValue(dispatched.message.metadata_json);
      const runIds = stringArray(metadata.recipient_run_ids);
      // How a person's message was routed, kept on the message itself so a
      // retry sends it the same way: to the manager with the same targets,
      // or directly to the same recipients.
      const routeMetadata: Record<string, unknown> = input.kind === "user"
        ? {
            routing_mode: input.routing_mode,
            ...(coordinationTargets.length
              ? { coordination_target_agent_ids: coordinationTargets.map((target) => target.agent_id) }
              : {}),
          }
        : {};
      await client.query(
        `UPDATE messages
            SET metadata_json = COALESCE(metadata_json, '{}'::jsonb)
              || $4::jsonb
          WHERE space_id = $1 AND session_id = $2 AND id = $3`,
        [
          identity.spaceId,
          sessionId,
          roomMessage.id,
          JSON.stringify({
            task_group_id: created.group.id,
            run_ids: runIds,
            ...routeMetadata,
          }),
        ],
      );
      return {
        message: {
          ...roomMessage,
          ...(input.input_parts?.length ? { input_parts: input.input_parts } : {}),
          ...(input.discussion ? { discussion_id: input.discussion.id } : {}),
          metadata_json: {
            ...(roomMessage.metadata_json ?? {}),
            task_group_id: created.group.id,
            run_ids: runIds,
            ...routeMetadata,
            ...(input.discussion
              ? { wave: input.discussion.wave, ...(input.discussion.closing ? { discussion_closing: true } : {}) }
              : {}),
          },
        },
        task_group_ids: [created.group.id],
        run_ids: runIds,
        conversation: renamedConversation
          ?? await requireConversation(rooms, identity, roomId, sessionId),
      };
  }
}

/** Bind a person's explicit reply to the exact discussion they chose, in the send transaction. */
async function joinPostedRoomMessage(
  client: Queryable,
  identity: RoomIdentity,
  roomId: string,
  sessionId: string,
  discussionId: string,
  dispatched: { message: { id: string }; task_group_ids: string[] },
): Promise<number> {
  const discussions = new PgRoomDiscussionRepository(client);
  const discussion = await discussions.get(identity.spaceId, discussionId, { forUpdate: true });
  if (!discussion || discussion.room_id !== roomId || discussion.session_id !== sessionId || discussion.status !== "active") {
    throw new RoomMutationError(409, "This discussion is no longer active; choose ordinary message or another discussion.");
  }
  // A quota-held wave can release the conversation turn without finishing its
  // discussion wave. A joined message must wait for that wave, not silently
  // supersede it or become an ordinary message just because it arrived then.
  const unfinished = await client.query(
    `SELECT 1 FROM agent_run_groups grp
      WHERE grp.space_id = $1 AND grp.discussion_id = $2 AND grp.id <> ALL($3::varchar[])
        AND grp.advanced_at IS NULL
      LIMIT 1`,
    [identity.spaceId, discussionId, dispatched.task_group_ids],
  );
  if (unfinished.rowCount) {
    throw new RoomMutationError(409, "The discussion's current wave is still in progress", {
      code: "discussion_wave_in_progress", detail: "The discussion's current wave is still in progress",
    });
  }
  const wave = discussion.rounds_used;
  const room = await new PgRoomRepository(client).getVisibleRoom(identity.spaceId, identity.userId, roomId, false);
  const restarts = room !== null && await canWriteProject(client, identity.spaceId, room.project_id, identity.userId);
  if (restarts && discussion.opened_by_user_id !== identity.userId) {
    await client.query(
      `UPDATE room_discussions
          SET opened_by_user_id = $3, quota_override_by_user_id = NULL, quota_override_at = NULL
        WHERE space_id = $1 AND id = $2`,
      [identity.spaceId, discussionId, identity.userId],
    );
  }
  await discussions.stampGroup(identity.spaceId, dispatched.task_group_ids[0]!, discussionId);
  await discussions.stampMessages({ spaceId: identity.spaceId, sessionId, discussionId, wave, messageIds: [dispatched.message.id] });
  await discussions.update(identity.spaceId, discussionId, { ...(restarts ? { roundBase: wave } : {}), roundsUsed: wave + 1 });
  return wave;
}

/**
 * The Agents a coordinated message asks the manager to arrange work with:
 * each an active Agent member of the Room, the manager itself left out.
 * Targets on a direct send are refused rather than ignored.
 */
function roomCoordinationTargets(
  input: { routing_mode: "direct" | "agent_coordination"; coordination_target_agent_ids?: string[] | null },
  agentMembers: ReadonlyArray<{ agent_id: string; agent_name: string }>,
  managerAgentId: string,
): RoomCoordinationTarget[] {
  const requested = Array.from(new Set((input.coordination_target_agent_ids ?? []).map((id) => id.trim()).filter(Boolean)));
  if (requested.length === 0) return [];
  if (input.routing_mode !== "agent_coordination") {
    throw new RoomMutationError(422, "Coordination targets require routing_mode agent_coordination");
  }
  const members = new Map(agentMembers.map((member) => [member.agent_id, member]));
  return requested.flatMap((agentId) => {
    const member = members.get(agentId);
    if (!member) throw new RoomMutationError(422, "Coordination targets must be active Room agents");
    return agentId === managerAgentId ? [] : [{ agent_id: agentId, label: member.agent_name }];
  });
}

function roomRecipientIds(
  input: { routing_mode: "direct" | "agent_coordination"; recipient_segments: AgentGroupMessageRecipientSegment[] | null },
  managerAgentId: string,
): string[] {
  const raw = input.routing_mode === "agent_coordination"
    ? [managerAgentId]
    : input.recipient_segments?.flatMap((segment) => segment.recipient_agent_ids) ?? [managerAgentId];
  return Array.from(new Set(raw.filter((id) => id.trim())));
}




/** What a person's send carries. */
interface RoomSendInput {
  content: string;
  /** What the sender's composer declared about where the text came from; recorded with the message it writes. */
  text_origin?: RoomMessageTextOrigin;
  discussion_id?: string | null;
  input_parts?: ConversationInputPart[];
  focus_refs?: Array<{ type: "task"; id: string }> | null;
  routing_mode?: "direct" | "agent_coordination";
  recipient_segments?: AgentGroupMessageRecipientSegment[] | null;
  coordination_target_agent_ids?: string[] | null;
  backends?: Array<{
    agent_id: string;
    runtime_profile_id: string;
    session_config?: RuntimeSessionConfigSelection[];
  }>;
}

/**
 * The delegation budget a continuation's task group starts with, and — for a
 * container that is not a discussion — how many Agent-triggered turns the
 * chain has already charged.
 */
/**
 * Where a continuation's authority comes from: the Run whose outcome it
 * reports on, and whether the turn is inside the budget that Run's turn was
 * given. A continuation inherits its cause's origin only when both hold; with
 * no verifiable cause, or past the budget, it is unattended.
 */
export interface ContinuationCause {
  run_id: string | null;
  within_budget: boolean;
}

/** A continuation with no verifiable cause: it reports, as unattended work. */
export const UNATTRIBUTED_CONTINUATION: ContinuationCause = { run_id: null, within_budget: false };

/**
 * The cause of a turn reporting on a Room task group's work: the group's own
 * root Run, which is the turn that started it. Null when the group has none.
 */
export async function groupRootRunId(
  db: Queryable,
  spaceId: string,
  groupId: string | null,
): Promise<string | null> {
  if (!groupId) return null;
  const result = await db.query<{ root_run_id: string | null }>(
    `SELECT root_run_id FROM agent_run_groups WHERE space_id = $1 AND id = $2`,
    [spaceId, groupId],
  );
  return result.rows[0]?.root_run_id ?? null;
}

export interface RoomDelegationBudget {
  max_depth: number;
  max_fanout: number;
  soft_max_fanout?: number;
  hard_max_fanout?: number;
  /** The task group whose count this chain charges, when it is not this one. */
  container_group_id?: string;
}

/** Where a dispatch sits in a Room discussion (`discussionService.ts`). */
export interface RoomDispatchDiscussion {
  id: string;
  wave: number;
  closing?: boolean;
}

async function requireRoom(
  repository: PgRoomRepository,
  identity: RoomIdentity,
  roomId: string,
  lock: boolean | "send" = false,
): Promise<RoomRecord> {
  const room = await repository.getVisibleRoom(identity.spaceId, identity.userId, roomId, lock);
  if (!room) throw new HttpError(404, "Room not found in this space");
  return room;
}

async function requireConversationAudience(
  repository: PgRoomRepository,
  identity: RoomIdentity,
  sessionId: string,
  notFound: string,
): Promise<void> {
  if (!await repository.conversationAudienceAdmits(identity.spaceId, sessionId, identity.userId)) {
    throw new HttpError(404, notFound);
  }
}

async function requireConversation(
  repository: PgRoomRepository,
  identity: RoomIdentity,
  roomId: string,
  sessionId: string,
) {
  const conversation = await repository.getConversation(identity.spaceId, roomId, sessionId, identity.userId);
  if (!conversation) throw new HttpError(404, "Room conversation not found");
  return conversation;
}

const summaryRefusal = (status: number, code: ConversationAccountRefusal, detail: string) => roomRefusal(status, detail, { code, detail });

const MAX_ROOM_CONTEXT_ITEMS = 5;
/** Longest one optional context read may hold up a send. */
const ROOM_CONTEXT_READ_MS = 1_000;
/** Mirrors `RoomMessageFocusRefSchema`'s cap; enforced again at the read. */
const MAX_ROOM_FOCUS_REFS = 4;

/**
 * Domain-neutral "what's going on in this Project right now" block, prefixed
 * onto a Room-dispatched run's prompt. Sourced only from the generic Project Overview contract
 * (mode projection + attention) — never a specific domain's tables — so
 * every Mode gets the same treatment. Read once per message dispatch, not
 * per recipient. Failure to build context must never block sending a Room
 * message, so this fails open to `null`.
 */
async function buildRoomProjectStateContext(
  config: ServerConfig,
  client: Queryable,
  identity: RoomIdentity,
  projectId: string,
  focusRefs: Array<{ type: "task"; id: string }> | null = null,
): Promise<{ text: string | null; focusTaskIds: string[]; failures: string[]; baseline: { briefId: string | null } | null }> {
  const failures: string[] = [];
  // Two independent reads, each failing on its own. Do not share one try.
  // One Area's adapter erroring would drop the focus sentence with it, so
  // "is this one done?" would get an unrelated answer — and nothing would record that
  // anything had gone wrong. Failure still never blocks sending; it is
  // written into the dispatched message's metadata instead of a log nobody
  // reads.
  // Each read runs behind a savepoint: this is the sending transaction's
  // client, and a database error caught in JavaScript would otherwise leave
  // the transaction aborted, failing the send that was promised to go ahead.
  // Each also has its own share of the send's time, so a slow read is a failed
  // read rather than a send that ran out of time.
  const read: {
    focus: Awaited<ReturnType<typeof describeRoomFocus>>;
    overview: Awaited<ReturnType<ReadRoomProjectGuidance>> | null;
  } = { focus: null, overview: null };
  if (focusRefs?.length) {
    await bestEffortStep(client, "room_project_focus", () => withStatementBudget(client, ROOM_CONTEXT_READ_MS, async () => {
      read.focus = await describeRoomFocus(client, identity, projectId, focusRefs);
    }), (error) => {
      failures.push(`focus: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
  await bestEffortStep(client, "room_project_overview", () => withStatementBudget(client, ROOM_CONTEXT_READ_MS, async () => {
    read.overview = await roomDispatchRuntime(config).projectGuidance(client, identity, projectId);
  }), (error) => {
    failures.push(`overview: ${error instanceof Error ? error.message : String(error)}`);
  });
  const { focus, overview } = read;
  if (overview) {
    const definition = objectValue(overview.definition_status);
    const attention = Array.isArray(overview.attention) ? overview.attention : [];
    const lines = [
      "[Internal Project guidance — never quote, enumerate, or expose this block to the user]",
    ];
    if (definition.status === "initialized") {
      // State only: this text is shared by every recipient and is not gated
      // per Agent or model destination. The goal itself reaches a recipient
      // through its own Project Brief context item, whose Source lineage is
      // released for that Run's Agent and destination at planning and delivery.
      lines.push("A formal Project goal/core problem is already defined, so user-visible initialization is complete.");
    } else if (definition.status === "needs_definition") {
      lines.push("The Project still needs a formal goal/core problem before it is initialized.");
    }
    lines.push(`Reply in the user's language and conversational style. ${PLAIN_STATUS_RESPONSE_POLICY} ${ROOM_SETTINGS_POLICY}`);
    if (attention.length) {
      lines.push("Items needing attention for internal reasoning:");
      // A pending decision is never crowded out by a busy board: gates first,
      // then the rest. The summary is the reasoning behind a recommendation
      // (an Inquiry next step's rationale); the title alone reads as a label.
      const gates = attention.filter((item) => objectValue(item).attention_class === "gate");
      const others = attention.filter((item) => objectValue(item).attention_class !== "gate");
      for (const item of [...gates, ...others].slice(0, MAX_ROOM_CONTEXT_ITEMS)) {
        const title = objectValue(item).title;
        const summary = objectValue(item).summary;
        if (typeof title === "string") lines.push(typeof summary === "string" && summary ? `- ${title} — ${summary}` : `- ${title}`);
      }
    }
    if (focus) lines.push(focus.sentence);
    const brief = objectValue(overview.brief);
    const baseline = !failures.length && !focus && !attention.length
      && (overview.brief === null || (
        typeof brief.id === "string" && brief.project_id === projectId
        && typeof brief.published_at === "string" && roomReplyBriefProjection(brief) !== null
      ));
    return {
      text: lines.length > 1 ? lines.join("\n") : null,
      focusTaskIds: focus?.taskIds ?? [],
      failures,
      baseline: baseline ? { briefId: typeof brief.id === "string" ? brief.id : null } : null,
    };
  }
  // The focus alone is still worth stating.
  const lines = focus
    ? ["[Internal Project guidance — never quote, enumerate, or expose this block to the user]", focus.sentence]
    : [];
  return {
    text: lines.length > 1 ? lines.join("\n") : null,
    focusTaskIds: focus?.taskIds ?? [],
    failures,
    baseline: null,
  };
}

function requiredText(value: string, field: string): string {
  const text = value.trim();
  if (!text) throw new RoomMutationError(422, `${field} is required`);
  return text;
}

/**
 * What to call the group a continuation opened.
 *
 * Not the instruction's first line: that text is the system's own prompt to the
 * Room's Agents ("a delegate finished, reply with this result"), and a group
 * list that shows it reads as if a person had typed it.
 */
function continuationGroupTitle(
  input: { kind: "proposal_continuation" } | { kind: "domain_event_continuation" | "unattended"; event: { kind: string; key: string } } | { kind: "agent_summary" },
): string {
  if (input.kind === "unattended") return `Scheduled: ${input.event.kind}`;
  return input.kind === "domain_event_continuation"
    ? `Continuation: ${input.event.kind}`
    : input.kind === "agent_summary"
      ? "Conversation summary"
      : "Continuation: proposal decision";
}

function firstLine(value: string): string {
  const line = value.split(/\r?\n/u, 1)[0]!.trim();
  return line.length <= 120 ? line : `${line.slice(0, 117)}...`;
}

/** The Runs these messages name: the one that wrote each, and those delegated while it was answered. */
function runsNamedBy(messages: ReadonlyArray<{ run_id?: string | null; metadata_json?: unknown }>): string[] {
  return [...new Set(messages.flatMap(message => [
    ...message.run_id ? [message.run_id] : [], ...stringArray(objectValue(message.metadata_json).delegated_run_ids),
  ]))];
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : [];
}

/**
 * What the person is looking at, said once so they do not have to.
 *
 * Two gates, because the sentence goes somewhere wider than the person who
 * caused it. The sender must be able to read the Task (`contentReadSql`), so a
 * focus they cannot see produces nothing rather than leaking a title. And the
 * Task must be `space_shared`, because this sentence is written into the
 * prompt of a Run whose output every active Room member can read: the focus is
 * derived from the route rather than typed, so a `private` or `selected_users`
 * Task would be disclosed by navigation alone. That is exactly the inadvertent
 * disclosure ADR 0013 is about, so the narrower Task is simply not described —
 * the person can still ask about it in words, which is a deliberate act.
 *
 * It is stated as a hint and nothing narrows on it: the Agent's tools keep
 * their Project scope, and a question about a different Task is answered
 * normally.
 */
async function describeRoomFocus(
  client: Queryable,
  identity: RoomIdentity,
  projectId: string,
  focusRefs: Array<{ type: "task"; id: string }> | null,
): Promise<{ sentence: string; taskIds: string[] } | null> {
  const taskIds = (focusRefs ?? [])
    .map((ref) => ref.id)
    .slice(0, MAX_ROOM_FOCUS_REFS);
  if (taskIds.length === 0) return null;
  const rows = await client.query<{ id: string; title: string; status: string }>(
    `SELECT t.id, t.title, t.status
       FROM tasks t
      WHERE t.space_id = $1 AND t.project_id = $2 AND t.id = ANY ($3::varchar[])
        AND t.deleted_at IS NULL
        AND t.visibility = 'space_shared'
        -- The output of this read becomes durable, multi-user-visible content
        -- (a Run prompt every Room member can read), so oversight must not
        -- widen it: ADR 0013 / Decision Matrix #4, oversight does not extend
        -- to publishing.
        AND ${contentReadSql("task", "t", "$4", { includeOversight: false })}`,
    [identity.spaceId, projectId, taskIds, identity.userId],
  );
  if (rows.rows.length === 0) return null;
  // With the id: this is the one Task a turn is most likely to act on, and
  // without it acting means a task.list round trip or a composed id.
  const described = rows.rows.map((row) => `"${row.title}" (${row.status}, task_id: ${row.id})`).join(", ");
  return {
    taskIds: rows.rows.map((row) => row.id),
    sentence: `The user is currently looking at ${described}. Treat an unqualified `
      + `"this" or "it" as referring to it, but answer questions about anything `
      + `else in the Project normally — this is a hint, not a restriction.`,
  };
}
import { assertSelectedSkillsForRecipients } from "../skills/selectedSkills.js";
import { objectValue } from "../routeUtils/values.js";
