import { roomAgentUseSql } from "../access/roomExecutionAccess.js";
import { randomUUID } from "node:crypto";
import type {
  CliAccountChoice,
  ConversationAttachmentAccessMode,
  ConversationAttachmentSummary,
  ConversationExecutionHostSummary,
  ConversationPrimarySummary,
} from "@rainver/protocol";
import { projectReadAccessSql, roomConversationAudienceSql } from "../access/contentAccessSql.js";
import { contentReadSql } from "../access/contentAccessSql.js";
import { isStale } from "../hosts/liveness.js";
import { withQueryableTransaction, type Queryable, type SpaceUserIdentity, requiredDateIso } from "../routeUtils/common.js";
import { effectiveAccountChoice } from "./accountChoice.js";
import { loadRuntimeProfileSnapshot } from "./runtimeProfileSnapshot.js";

export interface ExecutionSessionRow {
  id: string;
  space_id: string;
  project_id: string | null;
  room_id: string | null;
  project_folder_id: string | null;
}

export interface ExecutionContextRow {
  id: string;
  space_id: string;
  session_id: string;
  execution_host_id: string | null;
  primary_workspace_mode: "managed" | "location" | null;
  primary_project_folder_id: string | null;
  primary_workspace_location_id: string | null;
  state: "draft" | "initialized";
  initialized_at: string | null;
  initialized_by_user_id: string | null;
  dispatch_lock_id: string | null;
  queue_paused_at: string | null;
  workspace_baseline?: "committed"|"snapshot"|null;
  git_branch: string | null;
  git_head: string | null;
  git_dirty: boolean | null;
  git_execution_ready: boolean | null;
  git_observed_at: string | null;
  created_at: string;
  updated_at: string;
}

interface ExecutionAttachmentRow {
  git_dirty?:boolean|null;
  id: string;
  space_id: string;
  session_id: string;
  project_folder_id: string;
  workspace_location_id: string;
  folder_name: string;
  display_path: string | null;
  access_mode: ConversationAttachmentAccessMode;
  status: "active" | "revoked";
  granted_by_user_id: string;
  granted_at: string;
  updated_at: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
}

export interface ExecutionHostRow {
  id: string;
  name: string;
  kind: string;
  status: string;
  owner_user_id: string | null;
  last_heartbeat_at: string | null;
  managed_workspaces_json: unknown;
  capabilities_json: unknown;
  provider_proxy_base_url: string | null;
}

export interface ExecutionLocationRow {
  id: string;
  project_folder_id: string;
  folder_name: string;
  execution_host_id: string;
  display_path: string | null;
  branch: string | null;
  git_head: string | null;
  dirty: boolean | null;
  execution_ready: boolean;
  status: "active" | "stale" | "archived";
  host_name: string;
  host_kind: string;
  host_status: string;
  host_owner_user_id: string | null;
  last_heartbeat_at: string | null;
}

export interface RuntimeProfileRow {
  profile_name?: string;
  id: string;
  agent_id: string;
  agent_name: string;
  runtime_key: string;
  runtime_installation: string | null;
  execution_host_id: string | null;
  workspace_mode: "location" | "managed" | null;
  workspace_location_id: string | null;
  enabled: boolean;
  is_default: boolean;
  /** A Provider-bound runtime needs no account of its own on the Host. */
  backend_mode: "runtime_native" | "model_provider";
  model_provider_id: string | null;
  model_name: string | null;
}

interface ConversationRuntimeThreadRow {
  agent_id: string;
  execution_host_id: string;
  workspace_mode: "managed" | "location";
  workspace_location_id: string | null;
  runtime_key: string;
  runtime_installation: string;
  /** The account this conversation chose for its Agent, when it chose one. */
  account_choice?: CliAccountChoice | null;
  status: "active" | "session_reset" | "closed";
  /** How full the vendor session was after its last Run, and the handoff it was renewed from. */
  context_tokens: number | null;
  context_window_tokens: number | null;
  handoff_artifact_id: string | null;
  /** The summary written in the current vendor session, if any, and when the last Run ended. */
  summary_artifact_id: string | null;
  last_run_ended_at: string | Date | null;
}

const CONTEXT_COLUMNS = `id, space_id, session_id, execution_host_id,
  primary_workspace_mode, primary_project_folder_id, primary_workspace_location_id,
  state, initialized_at, initialized_by_user_id, dispatch_lock_id, queue_paused_at,
  workspace_baseline,git_branch, git_head, git_dirty, git_execution_ready, git_observed_at,
  created_at, updated_at`;

const ATTACHMENT_COLUMNS = `grant_row.id, grant_row.space_id, grant_row.session_id,
  grant_row.project_folder_id, grant_row.workspace_location_id,
  folder.name AS folder_name, location.display_path,location.dirty AS git_dirty,
  grant_row.access_mode, grant_row.status, grant_row.granted_by_user_id,
  grant_row.granted_at, grant_row.updated_at, grant_row.revoked_at,
  grant_row.revoked_by_user_id`;

export class PgConversationExecutionContextRepository {
  constructor(readonly db: Queryable) {}

  async getVisibleSession(
    identity: SpaceUserIdentity,
    sessionId: string,
    options: { forUpdate?: boolean; excludeWechatPersonal?: boolean } = {},
  ): Promise<ExecutionSessionRow | null> {
    const result = await this.db.query<ExecutionSessionRow>(
      `SELECT s.id, s.space_id, s.project_id, s.room_id, s.project_folder_id
         FROM sessions s
        WHERE s.id = $1
          AND s.space_id = $2
          AND s.status = 'active'
          AND (NOT $4::boolean OR (s.metadata_json->'wechat_personal' IS DISTINCT FROM 'true'::jsonb
              AND s.metadata_json->'private_participant' IS DISTINCT FROM 'true'::jsonb))
          AND (
            (s.room_id IS NULL AND s.user_id = $3)
            OR (s.room_id IS NOT NULL AND EXISTS (
              SELECT 1 FROM room_user_members member
               WHERE member.space_id = s.space_id
                 AND member.room_id = s.room_id
                 AND member.user_id = $3
                 AND member.status = 'active'
            ) AND ${roomConversationAudienceSql("s.space_id", "s.id", "$3")})
          )
          AND (
            s.project_id IS NULL
            OR ${projectReadAccessSql("s.space_id", "s.project_id", "$3")}
          )
        LIMIT 1${options.forUpdate ? " FOR UPDATE" : ""}`,
      [sessionId, identity.spaceId, identity.userId, options.excludeWechatPersonal ?? false],
    );
    return result.rows[0] ?? null;
  }

  async ensureDraft(session: ExecutionSessionRow): Promise<ExecutionContextRow> {
    const id = randomUUID();
    const now = new Date().toISOString();
    await this.db.query(
      `INSERT INTO conversation_execution_contexts
         (id, space_id, session_id, state, created_at, updated_at)
       VALUES ($1, $2, $3, 'draft', $4, $4)
       ON CONFLICT (session_id, space_id) DO NOTHING`,
      [id, session.space_id, session.id, now],
    );
    const context = await this.getContext(session.space_id, session.id);
    if (!context) throw new Error("conversation execution context was not persisted");
    return context;
  }

  async lockDraft(session: ExecutionSessionRow): Promise<ExecutionContextRow> {
    await this.ensureDraft(session);
    const result = await this.db.query<ExecutionContextRow>(
      `SELECT ${CONTEXT_COLUMNS}
         FROM conversation_execution_contexts
        WHERE space_id = $1 AND session_id = $2
        FOR UPDATE`,
      [session.space_id, session.id],
    );
    const context = result.rows[0];
    if (!context) throw new Error("conversation execution context disappeared while locking");
    return context;
  }

  async getContext(spaceId: string, sessionId: string): Promise<ExecutionContextRow | null> {
    const result = await this.db.query<ExecutionContextRow>(
      `SELECT ${CONTEXT_COLUMNS}
         FROM conversation_execution_contexts
        WHERE space_id = $1 AND session_id = $2
        LIMIT 1`,
      [spaceId, sessionId],
    );
    return result.rows[0] ?? null;
  }

  async initialize(input: {
    spaceId: string;
    sessionId: string;
    hostId: string;
    primaryMode: "managed" | "location";
    projectFolderId: string | null;
    locationId: string | null;
    userId: string;
    workspaceBaseline?:"committed"|"snapshot"|null;
    git: {
      branch: string | null;
      commitSha: string | null;
      dirty: boolean | null;
      executionReady: boolean;
      observedAt: string;
    };
  }): Promise<ExecutionContextRow> {
    const result = await this.db.query<ExecutionContextRow>(
      `UPDATE conversation_execution_contexts
          SET execution_host_id = $3,
              primary_workspace_mode = $4,
              primary_project_folder_id = $5,
              primary_workspace_location_id = $6,
              state = 'initialized',
              initialized_at = now(),
              initialized_by_user_id = $7,
              git_branch = $8,
              git_head = $9,
              git_dirty = $10,
              git_execution_ready = $11,
              git_observed_at = $12,
              workspace_baseline=$13,
              updated_at = now()
        WHERE space_id = $1 AND session_id = $2 AND state = 'draft'
        RETURNING ${CONTEXT_COLUMNS}`,
      [input.spaceId, input.sessionId, input.hostId, input.primaryMode, input.projectFolderId, input.locationId, input.userId, input.git.branch, input.git.commitSha, input.git.dirty, input.git.executionReady, input.git.observedAt,input.workspaceBaseline??null],
    );
    const context = result.rows[0];
    if (!context) {
      const existing = await this.getContext(input.spaceId, input.sessionId);
      if (!existing) throw new Error("conversation execution context was not found after initialization");
      return existing;
    }
    return context;
  }

  async moveWechatPersonalManagedHost(spaceId: string, sessionId: string, hostId: string) {
    await this.db.query(
      `UPDATE conversation_execution_contexts context
          SET execution_host_id=$3, git_branch=NULL, git_head=NULL, git_dirty=NULL,
              git_execution_ready=false, git_observed_at=now(), updated_at=now()
         FROM sessions session
        WHERE context.space_id=$1 AND context.session_id=$2 AND context.state='initialized'
          AND context.primary_workspace_mode='managed' AND context.execution_host_id IS DISTINCT FROM $3
          AND session.space_id=context.space_id AND session.id=context.session_id
          AND session.project_id IS NULL AND session.room_id IS NULL
          AND session.metadata_json->'wechat_personal'='true'::jsonb`,
      [spaceId, sessionId, hostId],
    );
  }

  async hasOpenIsolatedWorkspace(spaceId:string,sessionId:string,locationId:string):Promise<boolean>{
    return Boolean((await this.db.query(`SELECT 1 FROM execution_workspaces w JOIN workspace_change_sets c ON c.workspace_id=w.id WHERE w.space_id=$1 AND w.session_id=$2 AND w.workspace_location_id=$3 AND w.base_commit IS NOT NULL AND c.state='open' LIMIT 1`,[spaceId,sessionId,locationId])).rowCount);
  }

  async selectWorkspaceBaseline(spaceId:string,sessionId:string,mode:'committed'|'snapshot'){
    await this.db.query('UPDATE conversation_execution_contexts SET workspace_baseline=$3,updated_at=now() WHERE space_id=$1 AND session_id=$2',[spaceId,sessionId,mode]);
  }

  async listHosts(userId: string): Promise<ExecutionHostRow[]> {
    const result = await this.db.query<ExecutionHostRow>(
      `SELECT id, name, kind, status, owner_user_id, last_heartbeat_at, managed_workspaces_json, capabilities_json,
              provider_proxy_base_url
         FROM hosts
        WHERE kind = 'server' OR (owner_user_id = $1 AND status <> 'revoked')
        ORDER BY (kind = 'server') DESC, created_at ASC, id ASC`,
      [userId],
    );
    return result.rows;
  }

  async listProjectLocations(spaceId: string, projectId: string | null): Promise<ExecutionLocationRow[]> {
    if (!projectId) return [];
    const result = await this.db.query<ExecutionLocationRow>(
      `SELECT location.id, location.project_folder_id, folder.name AS folder_name,
              location.execution_host_id, location.display_path, location.branch, location.git_head, location.dirty,
              location.execution_ready, location.status,
              host.name AS host_name, host.kind AS host_kind, host.status AS host_status,
              host.owner_user_id AS host_owner_user_id, host.last_heartbeat_at
         FROM workspace_locations location
         JOIN project_folders folder
           ON folder.id = location.project_folder_id
          AND folder.space_id = location.space_id
          AND folder.project_id = $2
          AND folder.status = 'active'
         JOIN hosts host ON host.id = location.execution_host_id
        WHERE location.space_id = $1
          AND location.status <> 'archived'
        ORDER BY folder.is_primary DESC, folder.name ASC, location.id ASC`,
      [spaceId, projectId],
    );
    return result.rows;
  }

  async getLocation(spaceId: string, projectFolderId: string, locationId: string): Promise<ExecutionLocationRow | null> {
    const result = await this.db.query<ExecutionLocationRow>(
      `SELECT location.id, location.project_folder_id, folder.name AS folder_name,
              location.execution_host_id, location.display_path, location.branch, location.git_head, location.dirty,
              location.execution_ready, location.status,
              host.name AS host_name, host.kind AS host_kind, host.status AS host_status,
              host.owner_user_id AS host_owner_user_id, host.last_heartbeat_at
         FROM workspace_locations location
         JOIN project_folders folder
           ON folder.id = location.project_folder_id
          AND folder.space_id = location.space_id
          AND folder.status = 'active'
         JOIN hosts host ON host.id = location.execution_host_id
        WHERE location.id = $1 AND location.project_folder_id = $2 AND location.space_id = $3
          AND location.status <> 'archived'
        LIMIT 1`,
      [locationId, projectFolderId, spaceId],
    );
    return result.rows[0] ?? null;
  }

  async getRuntimeProfile(spaceId: string, agentId: string, profileId: string): Promise<RuntimeProfileRow | null> {
    const result = await this.db.query<RuntimeProfileRow>(
      `SELECT profile.id, profile.agent_id, agent.name AS agent_name,
              profile.runtime_key, profile.runtime_installation,
              profile.execution_host_id, profile.workspace_mode,
              profile.workspace_location_id, profile.enabled, profile.is_default, profile.backend_mode,
              profile.model_provider_id, profile.model_name
         FROM agent_runtime_profiles profile
         JOIN agents agent ON agent.id = profile.agent_id AND agent.space_id = profile.space_id
        WHERE profile.space_id = $1 AND profile.agent_id = $2 AND profile.id = $3
        LIMIT 1`,
      [spaceId, agentId, profileId],
    );
    return result.rows[0] ?? null;
  }

  async canAgentParticipate(session: ExecutionSessionRow, agentId: string, userId: string): Promise<boolean> {
    const result = await this.db.query<{ one: number }>(
      `SELECT 1 AS one
         FROM agents agent
        WHERE agent.id = $1 AND agent.space_id = $2 AND agent.status = 'active'
          AND (($3::varchar IS NOT NULL AND ${roomAgentUseSql("agent", "$4", "$3")})
            OR ($3::varchar IS NULL AND ${contentReadSql("agent", "agent", "$4")}))
        LIMIT 1`,
      [agentId, session.space_id, session.room_id, userId],
    );
    return Boolean(result.rows[0]);
  }

  async listConversationParticipantAgentIds(session: ExecutionSessionRow): Promise<string[]> {
    return (await this.listConversationParticipantAgents(session)).map((agent) => agent.agent_id);
  }

  async listConversationParticipantAgents(session: ExecutionSessionRow, includeAvailable = false): Promise<Array<{ agent_id: string; agent_name: string }>> {
    if (!session.room_id) {
      const agentId = await this.resolveConversationAgent(session.space_id, session.id, session.project_id);
      if (!agentId) return [];
      const agent = await this.db.query<{ agent_id: string; agent_name: string }>(
        `SELECT id AS agent_id, name AS agent_name
           FROM agents WHERE space_id = $1 AND id = $2 AND status = 'active' LIMIT 1`,
        [session.space_id, agentId],
      );
      return agent.rows;
    }
    const result = await this.db.query<{ agent_id: string; agent_name: string }>(
      `SELECT member.agent_id, agent.name AS agent_name
         FROM room_agent_members member
         JOIN agents agent ON agent.id = member.agent_id AND agent.space_id = member.space_id
        WHERE member.space_id = $1 AND member.room_id = $2 AND member.status = 'active'
          AND agent.status = 'active'
          AND ($4::boolean OR NOT EXISTS (SELECT 1 FROM conversation_execution_contexts ctx WHERE ctx.space_id=$1 AND ctx.session_id=$3 AND ctx.state='initialized')
            OR EXISTS (SELECT 1 FROM session_conversation_backends binding WHERE binding.space_id=$1 AND binding.session_id=$3 AND binding.agent_id=member.agent_id AND binding.participating))
        ORDER BY member.created_at ASC, member.agent_id ASC`,
      [session.space_id, session.room_id, session.id, includeAvailable],
    );
    return result.rows;
  }

  async listRuntimeProfiles(
    spaceId: string, agentId: string, projectId: string | null, allowOtherDefaultLocations = false,
  ): Promise<RuntimeProfileRow[]> {
    const result = await this.db.query<RuntimeProfileRow>(
      `SELECT profile.id, profile.agent_id, agent.name AS agent_name,
              profile.runtime_key, profile.runtime_installation,
              profile.name AS profile_name,
              profile.execution_host_id, profile.workspace_mode,
              profile.workspace_location_id, profile.enabled, profile.is_default, profile.backend_mode,
              profile.model_provider_id, profile.model_name
         FROM agent_runtime_profiles profile
         JOIN agents agent ON agent.id = profile.agent_id AND agent.space_id = profile.space_id
         LEFT JOIN workspace_locations location ON location.id = profile.workspace_location_id AND location.space_id = profile.space_id
         LEFT JOIN project_folders folder ON folder.id = location.project_folder_id AND folder.space_id = profile.space_id
        WHERE profile.space_id = $1 AND profile.agent_id = $2 AND profile.enabled = true
          AND ($4 OR profile.workspace_mode IS DISTINCT FROM 'location' OR folder.project_id = $3)
        ORDER BY profile.is_default DESC, profile.created_at ASC, profile.id ASC`,
      [spaceId, agentId, projectId, allowOtherDefaultLocations],
    );
    return result.rows;
  }

  async resolveConversationAgent(spaceId: string, sessionId: string, projectId: string | null): Promise<string | null> {
    const direct = await this.db.query<{ agent_id: string }>(
      `SELECT agent_id FROM sessions WHERE space_id = $1 AND id = $2
        AND room_id IS NULL AND agent_id IS NOT NULL AND status = 'active'`,
      [spaceId, sessionId],
    );
    if (direct.rows[0]) return direct.rows[0].agent_id;
    const manager = await this.db.query<{agent_id:string}>(
      `SELECT m.agent_id FROM sessions s JOIN room_agent_members m
         ON m.space_id=s.space_id AND m.room_id=s.room_id
        WHERE s.space_id=$1 AND s.id=$2 AND m.role='manager' AND m.status='active'`,
      [spaceId,sessionId]);
    if(manager.rows[0]) return manager.rows[0].agent_id;
    if (!projectId) return null;
    const assistant = await this.db.query<{ id: string }>(
      `SELECT id FROM agents
        WHERE space_id = $1 AND project_id = $2 AND agent_kind = 'system_assistant' AND status = 'active'
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [spaceId, projectId],
    );
    return assistant.rows[0]?.id ?? null;
  }

  async participationSnapshot(session: ExecutionSessionRow): Promise<{participant_agent_ids:string[];participants_revision:string}> {
    const result=await this.db.query<{revision:string}>(`SELECT md5(COALESCE((SELECT string_agg(agent_id || ':' || participating::text || ':' || updated_at::text, ',' ORDER BY agent_id) FROM session_conversation_backends WHERE space_id=$1 AND session_id=$2),'') || ':' || COALESCE((SELECT roster_revision::text FROM rooms WHERE space_id=$1 AND id=$3),'') || ':' || COALESCE((SELECT metadata_json->>'chair_agent_id' FROM sessions WHERE id=$2 AND space_id=$1),'')) AS revision`,[session.space_id,session.id,session.room_id]);
    return {participant_agent_ids:await this.listConversationParticipantAgentIds(session),participants_revision:result.rows[0]!.revision};
  }

  async getBinding(spaceId: string, sessionId: string, agentId: string): Promise<{
    runtime_profile_id: string;
  } | null> {
    const result = await this.db.query<{ runtime_profile_id: string }>(
      `SELECT runtime_profile_id
         FROM session_conversation_backends
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3
        LIMIT 1`,
      [spaceId, sessionId, agentId],
    );
    return result.rows[0] ?? null;
  }

  async listBindings(spaceId: string, sessionId: string): Promise<Array<{
    agent_id: string;
    runtime_profile_id: string;
    backend_mode: "runtime_native" | "model_provider";
    model_provider_id: string | null;
    model_name: string | null;
  }>> {
    const result = await this.db.query<{ agent_id: string; runtime_profile_id: string; backend_mode: "runtime_native" | "model_provider"; model_provider_id: string | null; model_name: string | null }>(
      `SELECT agent_id, runtime_profile_id, backend_mode_snapshot AS backend_mode,
              model_provider_id_snapshot AS model_provider_id, model_name_snapshot AS model_name
         FROM session_conversation_backends
        WHERE space_id = $1 AND session_id = $2 AND participating
          AND EXISTS (SELECT 1 FROM sessions s WHERE s.space_id=$1 AND s.id=$2
            AND (s.room_id IS NULL OR EXISTS (SELECT 1 FROM room_agent_members member
              WHERE member.space_id=$1 AND member.room_id=s.room_id AND member.agent_id=session_conversation_backends.agent_id AND member.status='active')))
        ORDER BY created_at ASC, agent_id ASC`,
      [spaceId, sessionId],
    );
    return result.rows;
  }

  async getConversationThread(spaceId: string, sessionId: string, agentId: string): Promise<ConversationRuntimeThreadRow | null> {
    const result = await this.db.query<ConversationRuntimeThreadRow>(
      `SELECT thread.agent_id, thread.execution_host_id, thread.workspace_mode, thread.workspace_location_id,
              thread.runtime_key, thread.runtime_installation, thread.status,
              thread.context_tokens, thread.context_window_tokens, thread.handoff_artifact_id,
              (SELECT summary.id FROM artifacts summary
                WHERE summary.space_id = thread.space_id AND summary.artifact_type = 'agent_handoff'
                  AND summary.metadata_json->>'host_thread_id' = thread.id
                  AND summary.metadata_json->>'manual_summary' = 'true'
                  AND thread.vendor_session_id IS NOT NULL
                  AND summary.metadata_json->>'vendor_session_id' = thread.vendor_session_id
                ORDER BY summary.created_at DESC LIMIT 1) AS summary_artifact_id,
              (SELECT last_run.ended_at FROM runs last_run
                WHERE last_run.space_id = thread.space_id AND last_run.id = thread.last_run_id) AS last_run_ended_at
         FROM host_threads thread
        WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.agent_id = $3
          AND thread.container_kind = 'conversation' AND thread.delegation_id IS NULL AND thread.status IN ('active', 'session_reset')
        LIMIT 1`,
      [spaceId, sessionId, agentId],
    );
    const thread = result.rows[0];
    if (!thread) return null;
    const { choice } = await effectiveAccountChoice(this.db, {
      spaceId, sessionId, agentId, hostId: thread.execution_host_id, runtimeKey: thread.runtime_key,
    });
    return { ...thread, account_choice: choice };
  }

  async bindRuntime(input: {
    spaceId: string;
    sessionId: string;
    userId: string;
    agentId: string;
    profileId: string;
  }): Promise<void> {
    const now = new Date().toISOString();
    await withQueryableTransaction(this.db, async (db) => {
      const profile = await loadRuntimeProfileSnapshot(db, {
        spaceId: input.spaceId,
        agentId: input.agentId,
        profileId: input.profileId,
      });
      if (!profile) throw new Error("conversation runtime profile was not found");

      await db.query(
        `INSERT INTO session_conversation_backends (
           id, space_id, session_id, bound_by_user_id, agent_id, runtime_profile_id,
           runtime_key_snapshot, backend_mode_snapshot,
           model_name_snapshot, model_provider_id_snapshot,
           runtime_config_snapshot_json, runtime_policy_snapshot_json,
           created_at, updated_at
         ) VALUES (
           $1::varchar, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::varchar,
           $7::varchar(128), $8::varchar(32), $9, $10, $11::jsonb, $12::jsonb,
           $13::timestamptz, $13::timestamptz
         )
         ON CONFLICT ON CONSTRAINT uq_session_conversation_backends_session_agent
         DO UPDATE SET
           runtime_profile_id = EXCLUDED.runtime_profile_id,
           runtime_key_snapshot = EXCLUDED.runtime_key_snapshot,
           backend_mode_snapshot = EXCLUDED.backend_mode_snapshot,
           model_name_snapshot = EXCLUDED.model_name_snapshot,
           model_provider_id_snapshot = EXCLUDED.model_provider_id_snapshot,
           runtime_config_snapshot_json = EXCLUDED.runtime_config_snapshot_json,
           runtime_policy_snapshot_json = EXCLUDED.runtime_policy_snapshot_json,
           updated_at = EXCLUDED.updated_at`,
        [
          randomUUID(),
          input.spaceId,
          input.sessionId,
          input.userId,
          input.agentId,
          input.profileId,
          profile.runtime_key,
          profile.backend_mode,
          profile.model_name,
          profile.model_provider_id,
          JSON.stringify(profile.runtime_config_json),
          JSON.stringify(profile.runtime_policy_json),
          now,
        ],
      );
    });
  }

  async listAttachments(spaceId: string, sessionId: string): Promise<ExecutionAttachmentRow[]> {
    const result = await this.db.query<ExecutionAttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS}
         FROM conversation_folder_access_grants grant_row
         JOIN project_folders folder
           ON folder.id = grant_row.project_folder_id
          AND folder.space_id = grant_row.space_id
         JOIN workspace_locations location
           ON location.id = grant_row.workspace_location_id
          AND location.project_folder_id = grant_row.project_folder_id
        WHERE grant_row.space_id = $1 AND grant_row.session_id = $2
        ORDER BY grant_row.granted_at ASC, grant_row.id ASC`,
      [spaceId, sessionId],
    );
    return result.rows;
  }

  async getAttachment(spaceId: string, sessionId: string, attachmentId: string): Promise<ExecutionAttachmentRow | null> {
    const result = await this.db.query<ExecutionAttachmentRow>(
      `SELECT ${ATTACHMENT_COLUMNS}
         FROM conversation_folder_access_grants grant_row
         JOIN project_folders folder
           ON folder.id = grant_row.project_folder_id
          AND folder.space_id = grant_row.space_id
         JOIN workspace_locations location
           ON location.id = grant_row.workspace_location_id
          AND location.project_folder_id = grant_row.project_folder_id
        WHERE grant_row.id = $1 AND grant_row.space_id = $2 AND grant_row.session_id = $3
        LIMIT 1`,
      [attachmentId, spaceId, sessionId],
    );
    return result.rows[0] ?? null;
  }

  async insertAttachment(input: {
    spaceId: string;
    sessionId: string;
    projectFolderId: string;
    locationId: string;
    accessMode: ConversationAttachmentAccessMode;
    userId: string;
  }): Promise<ExecutionAttachmentRow> {
    const id = randomUUID();
    await this.db.query(
      `INSERT INTO conversation_folder_access_grants (
         id, space_id, session_id, project_folder_id, workspace_location_id,
         access_mode, status, granted_by_user_id, granted_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, now(), now())
       RETURNING id`,
      [id, input.spaceId, input.sessionId, input.projectFolderId, input.locationId, input.accessMode, input.userId],
    );
    return (await this.getAttachment(input.spaceId, input.sessionId, id))!;
  }

  async setAttachmentAccess(spaceId: string, sessionId: string, attachmentId: string, accessMode: ConversationAttachmentAccessMode): Promise<ExecutionAttachmentRow | null> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE conversation_folder_access_grants
          SET access_mode = $4, updated_at = now()
        WHERE id = $1 AND space_id = $2 AND session_id = $3 AND status = 'active'
        RETURNING id`,
      [attachmentId, spaceId, sessionId, accessMode],
    );
    return result.rows[0] ? this.getAttachment(spaceId, sessionId, attachmentId) : null;
  }

  async revokeAttachment(spaceId: string, sessionId: string, attachmentId: string, userId: string): Promise<ExecutionAttachmentRow | null> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE conversation_folder_access_grants
          SET status = 'revoked', revoked_at = now(), revoked_by_user_id = $4, updated_at = now()
        WHERE id = $1 AND space_id = $2 AND session_id = $3 AND status = 'active'
        RETURNING id`,
      [attachmentId, spaceId, sessionId, userId],
    );
    return result.rows[0] ? this.getAttachment(spaceId, sessionId, attachmentId) : null;
  }

  async latestRunId(spaceId: string, sessionId: string): Promise<string | null> {
    const result = await this.db.query<{ id: string }>(
      `SELECT id FROM runs WHERE space_id = $1 AND session_id = $2 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [spaceId, sessionId],
    );
    return result.rows[0]?.id ?? null;
  }
}

/**
 * Whether this host is actually reachable right now.
 *
 * The built-in host is not exempt. Its daemon runs in a container that can be
 * stopped. Do not report it online regardless: "Server" would be a usable
 * backend with nothing running behind it. What does not apply to it is
 * *ownership* — it has no owner (ADR 0016 §3) — which is a different check.
 */
export function hostIsOnline(host: Pick<ExecutionHostRow, "kind" | "status" | "last_heartbeat_at">): boolean {
  return host.status === "online" && !isStale(host.last_heartbeat_at);
}

export function hostSummary(host: ExecutionHostRow, sessionId: string): ConversationExecutionHostSummary {
  return {
    host_id: host.id,
    host_name: host.name,
    host_kind: host.kind,
    online: hostIsOnline(host),
    isolated_workspaces_available:(host.capabilities_json as {execution_workspaces?:{version:number}}|null)?.execution_workspaces?.version===2,
    managed_workspace_available: hostIsOnline(host) || hasConversationWorkspace(host.managed_workspaces_json, sessionId),
    daemon_last_heartbeat_at: host.last_heartbeat_at ? requiredDateIso(host.last_heartbeat_at) : null,
  };
}

function hasConversationWorkspace(value: unknown, sessionId: string): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((item) => item && typeof item === "object"
    && (item as Record<string, unknown>).container_kind === "conversation"
    && (item as Record<string, unknown>).container_id === sessionId);
}

export function attachmentSummary(row: ExecutionAttachmentRow): ConversationAttachmentSummary {
  return {
    id: row.id,
    project_folder_id: row.project_folder_id,
    workspace_location_id: row.workspace_location_id,
    folder_name: row.folder_name,
    git_dirty:row.git_dirty??null,
    display_path: row.display_path,
    access_mode: row.access_mode,
    status: row.status,
    granted_by_user_id: row.granted_by_user_id,
    granted_at: requiredDateIso(row.granted_at),
    updated_at: requiredDateIso(row.updated_at),
    revoked_at: row.revoked_at ? requiredDateIso(row.revoked_at) : null,
  };
}

export function primarySummary(
  context: Pick<ExecutionContextRow, "primary_workspace_mode" | "primary_project_folder_id" | "primary_workspace_location_id">,
  location: ExecutionLocationRow | null,
  sessionId: string,
): ConversationPrimarySummary | null {
  if (context.primary_workspace_mode === "managed") {
    return { kind: "managed", managed_workspace_id: sessionId, display_path: null };
  }
  if (context.primary_workspace_mode === "location" && context.primary_project_folder_id && context.primary_workspace_location_id) {
    return {
      kind: "location",
      project_folder_id: context.primary_project_folder_id,
      workspace_location_id: context.primary_workspace_location_id,
      display_path: location?.display_path ?? null,
    };
  }
  return null;
}
