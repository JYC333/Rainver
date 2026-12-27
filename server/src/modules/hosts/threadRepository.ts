import { randomUUID } from "node:crypto";
import type { Queryable } from "../routeUtils/common.js";
import { HARD_TERMINAL_RUN_STATUSES } from "../runs/orchestrationResults.js";
import { lastLaunchInterruptedSql, runInterruption } from "../runs/runInterruption.js";
import { launchRecordResetSql } from "./agentHostResetGeneration.js";

/**
 * A host thread pins a run-file-lifecycle conversation to one
 * WorkspaceLocation. See `server/src/db/schema/hostThreads.ts` for the
 * invariants this row encodes.
 */
export interface HostThread {
  id: string;
  space_id: string | null;
  execution_host_id: string | null;
  workspace_location_id: string | null;
  workspace_mode: "location" | "managed";
  task_id: string | null;
  agent_id: string | null;
  session_id: string | null;
  container_kind: "direct" | "conversation" | null;
  container_user_id: string | null;
  /** Read-model joins retained for navigation; not stored on the thread row. */
  project_folder_id: string | null;
  host_id: string;
  runtime_key: string;
  runtime_installation: string;
  vendor_session_id: string | null;
  last_run_id: string | null;
  last_session_id: string | null;
  dispatch_lock_id: string | null;
  retired_vendor_session_ids: string[];
  status: "active" | "session_reset" | "closed";
  created_by_user_id: string;
  created_at: string;
  updated_at: string;
  /** Non-null while this thread's managed workspace is awaiting archive. */
  pending_archive_at: string | null;
  /** Digest of the identity block + rules the live vendor session last received. */
  identity_digest: string | null;
  identity_digest_run_id: string | null;
  /** Context occupancy the runtime reported after the last Run, and its window. */
  context_tokens: number | null;
  context_window_tokens: number | null;
  /** The handoff document the current vendor session was seeded from. */
  handoff_artifact_id: string | null;
}

const COLUMNS = `id, space_id, execution_host_id, workspace_location_id, workspace_mode, task_id, session_id, agent_id, container_kind, container_user_id, runtime_key, runtime_installation, vendor_session_id,
  last_run_id, last_session_id, dispatch_lock_id, retired_vendor_session_ids, status, created_by_user_id, created_at, updated_at, pending_archive_at,
  identity_digest, identity_digest_run_id, context_tokens, context_window_tokens, handoff_artifact_id`;

/** In `recordRunOutcome`: the same vendor session now reports less in context than before. */
/** The Host a thread executes on: its own, or (a Location thread, whose own is null) its Location's. Over `thread`. */
const THREAD_ON_HOST_SQL = `COALESCE(thread.execution_host_id, (
  SELECT wl.execution_host_id FROM workspace_locations wl WHERE wl.id = thread.workspace_location_id))`;
const COMPACTED_SQL = `($7::integer IS NOT NULL AND context_tokens IS NOT NULL AND $7::integer < context_tokens
                  AND ($3::varchar IS NULL OR vendor_session_id IS NOT DISTINCT FROM $3::varchar))`;

function normalizeReturnedThread(row: HostThread): HostThread {
  const iso = (value: unknown): string | null => value instanceof Date
    ? value.toISOString()
    : typeof value === "string" ? value : null;
  return {
    ...row,
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    pending_archive_at: iso(row.pending_archive_at),
  };
}

export class PgHostThreadRepository {
  constructor(private readonly db: Queryable) {}

  async create(input: {
    executionHostId?: string | null;
    workspaceLocationId: string;
    runtimeKey: string;
    runtimeInstallation?: string;
    createdByUserId: string;
    taskId?: string | null;
  }): Promise<HostThread> {
    const id = randomUUID();
    const now = new Date().toISOString();
    const result = await this.db.query<HostThread>(
      `INSERT INTO host_threads (
         id, execution_host_id, workspace_location_id, workspace_mode, task_id, runtime_key, runtime_installation, status, created_by_user_id, created_at, updated_at
       ) VALUES ($1, $2, $3, 'location', $4, $5, $6, 'active', $7, $8, $8)
       RETURNING ${COLUMNS}`,
      [id, input.executionHostId ?? null, input.workspaceLocationId, input.taskId ?? null, input.runtimeKey, input.runtimeInstallation ?? "own", input.createdByUserId, now],
    );
    return result.rows[0]!;
  }

  async createForConversationAgent(input: {
    executionHostId: string;
    workspaceMode: "location" | "managed";
    workspaceLocationId?: string | null;
    spaceId: string;
    sessionId: string;
    agentId: string;
    runtimeKey: string;
    runtimeInstallation?: string;
    createdByUserId: string;
  }): Promise<HostThread> {
    if (input.workspaceMode === "location" && !input.workspaceLocationId) {
      throw new Error("Location-mode conversation host threads require a workspace location");
    }
    if (input.workspaceMode === "managed" && input.workspaceLocationId) {
      throw new Error("Managed-mode conversation host threads cannot have a workspace location");
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const result = await this.db.query<HostThread>(
      `INSERT INTO host_threads (
         id, space_id, execution_host_id, workspace_location_id, workspace_mode, session_id, agent_id, container_kind,
         runtime_key, runtime_installation, status, created_by_user_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'conversation', $8, $9, 'active', $10, $11, $11)
       RETURNING ${COLUMNS}`,
      [id, input.spaceId, input.executionHostId, input.workspaceLocationId ?? null, input.workspaceMode, input.sessionId, input.agentId, input.runtimeKey, input.runtimeInstallation ?? "own", input.createdByUserId, now],
    );
    return result.rows[0]!;
  }

  /** The canonical live Conversation × Agent thread; uniqueness is enforced by the partial index. */
  async getOrCreateForConversationAgent(input: {
    executionHostId: string;
    workspaceMode: "location" | "managed";
    workspaceLocationId?: string | null;
    spaceId: string;
    sessionId: string;
    agentId: string;
    runtimeKey: string;
    runtimeInstallation?: string;
    createdByUserId: string;
  }): Promise<HostThread> {
    if (input.workspaceMode === "location" && !input.workspaceLocationId) {
      throw new Error("Location-mode conversation host threads require a workspace location");
    }
    if (input.workspaceMode === "managed" && input.workspaceLocationId) {
      throw new Error("Managed-mode conversation host threads cannot have a workspace location");
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const inserted = await this.db.query<HostThread>(
      `INSERT INTO host_threads (
         id, space_id, execution_host_id, workspace_location_id, workspace_mode, session_id, agent_id, container_kind,
         runtime_key, runtime_installation, status, created_by_user_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'conversation', $8, $9, 'active', $10, $11, $11)
       ON CONFLICT (session_id, agent_id) WHERE container_kind = 'conversation' AND status IN ('active', 'session_reset') AND session_id IS NOT NULL AND delegation_id IS NULL DO NOTHING
       RETURNING ${COLUMNS}`,
      [id, input.spaceId, input.executionHostId, input.workspaceLocationId ?? null, input.workspaceMode, input.sessionId, input.agentId, input.runtimeKey, input.runtimeInstallation ?? "own", input.createdByUserId, now],
    );
    if (inserted.rows[0]) return inserted.rows[0];
    const existing = await this.getForConversationAgent(input.spaceId, input.sessionId, input.agentId);
    if (!existing) throw new Error("Conversation Agent host thread disappeared after a conflicting insert");
    return existing;
  }

  async getForConversationAgent(spaceId: string, sessionId: string, agentId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `SELECT ${COLUMNS} FROM host_threads
        WHERE space_id = $1 AND session_id = $2 AND agent_id = $3 AND container_kind = 'conversation' AND delegation_id IS NULL
          AND status IN ('active', 'session_reset')
        LIMIT 1`,
      [spaceId, sessionId, agentId],
    );
    return result.rows[0] ?? null;
  }

  /** End a settled vendor thread while keeping its Runs and managed files in place. */
  async closeForRuntimeReplacement(threadId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads SET status='closed', updated_at=now()
       WHERE id=$1 AND container_kind='conversation' AND delegation_id IS NULL
         AND status IN ('active','session_reset') AND dispatch_lock_id IS NULL`,
      [threadId],
    );
    return Boolean(result.rowCount);
  }

  /**
   * Takes up the session this conversation's Agent left on an account, so a
   * return to it continues there and reads what was said since. Only a thread
   * whose work ended after `since` (the last explicit reset); null when there
   * is none and a new thread is needed.
   */
  async reopenForAccount(input: { spaceId: string; sessionId: string; agentId: string; hostId: string; runtimeKey: string; installation: string; since: string | null }): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `UPDATE host_threads SET status='active', updated_at=now()
        WHERE id=(SELECT thread.id FROM host_threads thread JOIN runs run ON run.id=thread.last_run_id
          WHERE thread.space_id=$1 AND thread.session_id=$2 AND thread.agent_id=$3 AND thread.execution_host_id=$4
            AND thread.runtime_key=$5 AND thread.runtime_installation=$6 AND thread.container_kind='conversation'
            AND thread.delegation_id IS NULL AND thread.status='closed' AND thread.pending_archive_at IS NULL
            AND thread.dispatch_lock_id IS NULL AND thread.vendor_session_id IS NOT NULL
            AND ($7::timestamptz IS NULL OR run.created_at > $7::timestamptz)
          ORDER BY run.created_at DESC, thread.id LIMIT 1)
        RETURNING ${COLUMNS}`,
      [input.spaceId, input.sessionId, input.agentId, input.hostId, input.runtimeKey, input.installation, input.since],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Ends the thread a person's direct chats with one Agent share when the Agent
   * now uses another account of the same CLI copy. The vendor session belongs
   * to the earlier account, so the next turn starts a new one; Runs and managed
   * files stay. False while a turn or Run still uses it.
   */
  async closeDirectForAccountChange(threadId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads t SET status='closed', updated_at=now()
       WHERE t.id=$1 AND t.container_kind='direct' AND t.status IN ('active','session_reset') AND t.dispatch_lock_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.host_task_thread_id=t.id
           AND r.status IN ('queued','running','cancelling','waiting_for_review','waiting_for_dependency'))`,
      [threadId],
    );
    return Boolean(result.rowCount);
  }

  /** A delegation never borrows the ordinary Conversation × Agent vendor session. */
  async getOrCreateForDelegation(input: {
    delegationId: string; executionHostId: string; workspaceLocationId: string;
    spaceId: string; sessionId: string; agentId: string; runtimeKey: string;
    runtimeInstallation?: string; createdByUserId: string;
  }): Promise<HostThread> {
    const result = await this.db.query<HostThread>(
      `INSERT INTO host_threads (id,space_id,execution_host_id,workspace_location_id,workspace_mode,
         session_id,agent_id,container_kind,delegation_id,runtime_key,runtime_installation,status,created_by_user_id,created_at,updated_at)
       VALUES($1,$2,$3,$4,'location',$5,$6,'conversation',$7,$8,$9,'active',$10,now(),now())
       ON CONFLICT (delegation_id) WHERE delegation_id IS NOT NULL AND status IN ('active','session_reset')
       DO UPDATE SET updated_at=host_threads.updated_at
       WHERE host_threads.space_id=EXCLUDED.space_id AND host_threads.session_id=EXCLUDED.session_id
         AND host_threads.agent_id=EXCLUDED.agent_id AND host_threads.execution_host_id=EXCLUDED.execution_host_id
         AND host_threads.workspace_location_id=EXCLUDED.workspace_location_id
       RETURNING ${COLUMNS}`,
      [randomUUID(),input.spaceId,input.executionHostId,input.workspaceLocationId,input.sessionId,input.agentId,
       input.delegationId,input.runtimeKey,input.runtimeInstallation??'own',input.createdByUserId]);
    if(!result.rows[0])throw new Error('Delegation thread scope changed');
    return result.rows[0];
  }

  async getOrCreateForDirect(input: {
    executionHostId?: string | null;
    workspaceMode: "location" | "managed";
    workspaceLocationId?: string | null;
    userId: string;
    agentId: string;
    runtimeKey: string;
    runtimeInstallation?: string;
    createdByUserId: string;
  }): Promise<HostThread> {
    if (input.workspaceMode === "location" && !input.workspaceLocationId) {
      throw new Error("Location-mode direct host threads require a workspace location");
    }
    if (input.workspaceMode === "managed" && input.workspaceLocationId) {
      throw new Error("Managed-mode direct host threads cannot have a workspace location");
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    const inserted = await this.db.query<HostThread>(
      `INSERT INTO host_threads (
         id, execution_host_id, workspace_location_id, workspace_mode, agent_id, container_kind,
         container_user_id, runtime_key, runtime_installation, status,
         created_by_user_id, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 'direct', $6, $7, $8, 'active', $9, $10, $10)
       ON CONFLICT (agent_id, container_user_id) WHERE status IN ('active', 'session_reset') DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        id,
        input.executionHostId ?? null,
        input.workspaceLocationId ?? null,
        input.workspaceMode,
        input.agentId,
        input.userId,
        input.runtimeKey,
        input.runtimeInstallation ?? "own",
        input.createdByUserId,
        now,
      ],
    );
    if (inserted.rows[0]) return inserted.rows[0];
    const existing = await this.getForDirect(input.agentId, input.userId);
    if (!existing) throw new Error("Direct host thread disappeared after a conflicting insert");
    return existing;
  }

  /**
   * Scoped by both Location and Task so a caller cannot resume another Task's
   * vendor session by borrowing its thread id. The row lock is intentional:
   * Task admission checks the latest Run immediately after this read, and
   * those two observations must describe one serialized thread state.
   */
  async getForLocation(threadId: string, workspaceLocationId: string, taskId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `SELECT ${COLUMNS} FROM host_threads
        WHERE id = $1 AND workspace_location_id = $2
          AND task_id = $3
          AND task_id IS NOT NULL AND session_id IS NULL AND agent_id IS NULL
          AND status IN ('active', 'session_reset')
        LIMIT 1
        FOR UPDATE`,
      [threadId, workspaceLocationId, taskId],
    );
    return result.rows[0] ?? null;
  }

  async getForDirect(agentId: string, userId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `SELECT ${COLUMNS} FROM host_threads
        WHERE agent_id = $1 AND container_kind = 'direct'
          AND container_user_id = $2 AND status IN ('active', 'session_reset')
        LIMIT 1`,
      [agentId, userId],
    );
    return result.rows[0] ?? null;
  }

  async claimDirectDispatch(threadId: string, dispatchLockId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET dispatch_lock_id = $2, updated_at = now()
        WHERE id = $1 AND agent_id IS NOT NULL
          AND container_kind = 'direct'
          AND status IN ('active', 'session_reset')
          AND dispatch_lock_id IS NULL`,
      [threadId, dispatchLockId],
    );
    return result.rowCount === 1;
  }

  async claimConversationDispatch(threadId: string, dispatchLockId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET dispatch_lock_id = $2, updated_at = now()
        WHERE id = $1 AND session_id IS NOT NULL AND agent_id IS NOT NULL
          AND container_kind = 'conversation'
          AND status IN ('active', 'session_reset')
          AND dispatch_lock_id IS NULL`,
      [threadId, dispatchLockId],
    );
    return result.rowCount === 1;
  }

  async recordDirectDispatch(threadId: string, input: { lastRunId: string; sessionId: string; dispatchLockId: string }): Promise<void> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET last_run_id = $2, last_session_id = $3, dispatch_lock_id = $2, updated_at = now()
        WHERE id = $1 AND agent_id IS NOT NULL
          AND container_kind = 'direct'
          AND status IN ('active', 'session_reset')
          AND dispatch_lock_id = $4`,
      [threadId, input.lastRunId, input.sessionId, input.dispatchLockId],
    );
    if (result.rowCount !== 1) {
      throw new Error(`Direct host thread ${threadId} lost its dispatch lock before Run creation completed`);
    }
  }

  async recordConversationDispatch(threadId: string, input: { lastRunId: string; sessionId: string; dispatchLockId: string }): Promise<void> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET last_run_id = $2, last_session_id = $3, dispatch_lock_id = $2, updated_at = now()
        WHERE id = $1 AND session_id IS NOT NULL AND agent_id IS NOT NULL
          AND container_kind = 'conversation'
          AND status IN ('active', 'session_reset')
          AND dispatch_lock_id = $4`,
      [threadId, input.lastRunId, input.sessionId, input.dispatchLockId],
    );
    if (result.rowCount !== 1) {
      throw new Error(`Conversation host thread ${threadId} lost its dispatch lock before Run creation completed`);
    }
  }

  /**
   * Close every Conversation × Agent thread for a Room member.
   *
   * Two things are archived here and they have different owners. The Agent's
   * **runtime profile** — its login, its vendor sessions, its CLI auto-memory
   * — is the Agent's alone, so it is archived whenever that Agent leaves,
   * which is what keeps what it learned in this Room out of the next one. The
   * shared Conversation **cwd** belongs to every Agent in the Session, so it
   * follows only when the last one leaves. Do not gate the profile archive on
   * the last Agent leaving: `pending_archive_at` would stay null while others
   * remain, and what this Agent learned stays in the Room.
   */
  async closeConversationAgentForRoom(spaceId: string, roomId: string, agentId: string): Promise<
    Array<HostThread & { include_workspace: boolean }>
  > {
    const result = await this.db.query<HostThread & { include_workspace: boolean }>(
      `UPDATE host_threads thread
          SET status = 'closed',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              pending_archive_at = COALESCE(thread.pending_archive_at, now()),
              archive_generation = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_generation IS NULL
                                        THEN nextval('managed_workspace_generation_seq') ELSE thread.archive_generation END,
              -- Fixed with the generation: whatever membership does next, every send of this archive means the same.
              archive_include_workspace = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_include_workspace IS NULL
                THEN (thread.workspace_mode = 'managed' AND NOT EXISTS (
                  SELECT 1 FROM host_threads other
                   WHERE other.id <> thread.id
                     AND other.session_id = thread.session_id
                     AND other.space_id = thread.space_id
                     AND other.container_kind = 'conversation'
                     AND other.status IN ('active', 'session_reset')))
                ELSE thread.archive_include_workspace END,
              archive_scope_confirmed = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_include_workspace IS NULL
                THEN true ELSE thread.archive_scope_confirmed END,
              updated_at = now()
        FROM sessions conversation
       WHERE thread.session_id = conversation.id
         AND thread.space_id = conversation.space_id
         AND conversation.space_id = $1
         AND conversation.room_id = $2
         AND thread.agent_id = $3
         AND thread.container_kind = 'conversation'
         AND thread.status IN ('active', 'session_reset')
      RETURNING thread.*, thread.archive_include_workspace AS include_workspace`,
      [spaceId, roomId, agentId],
    );
    return result.rows.map((row) => ({ ...normalizeReturnedThread(row), include_workspace: row.include_workspace }));
  }

  /**
   * Close every thread of one Project direct conversation, which is its own
   * Conversation container (no Room): each Agent's runtime profile archives,
   * and the shared managed cwd moves exactly once, with the first managed
   * thread. Same intent fields as a Room removal, fixed when this commits.
   */
  async closeDirectConversationThreads(spaceId: string, sessionId: string): Promise<
    Array<HostThread & { include_workspace: boolean }>
  > {
    const result = await this.db.query<HostThread & { include_workspace: boolean }>(
      `WITH closing AS (
         SELECT thread.id,
                thread.workspace_mode = 'managed'
                  AND thread.id = (SELECT min(managed.id) FROM host_threads managed
                                    WHERE managed.space_id = thread.space_id AND managed.session_id = thread.session_id
                                      AND managed.container_kind = 'conversation' AND managed.workspace_mode = 'managed'
                                      AND managed.status IN ('active', 'session_reset')) AS include_workspace
           FROM host_threads thread
           JOIN sessions conversation ON conversation.id = thread.session_id AND conversation.space_id = thread.space_id
          WHERE thread.space_id = $1 AND thread.session_id = $2
            AND conversation.room_id IS NULL
            AND thread.container_kind = 'conversation' AND thread.agent_id IS NOT NULL
            AND thread.status IN ('active', 'session_reset')
          ORDER BY thread.id
          FOR UPDATE OF thread
       )
       UPDATE host_threads thread
          SET status = 'closed',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              pending_archive_at = COALESCE(thread.pending_archive_at, now()),
              archive_generation = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_generation IS NULL
                                        THEN nextval('managed_workspace_generation_seq') ELSE thread.archive_generation END,
              archive_include_workspace = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_include_workspace IS NULL
                THEN closing.include_workspace ELSE thread.archive_include_workspace END,
              archive_scope_confirmed = CASE WHEN thread.pending_archive_at IS NULL OR thread.archive_include_workspace IS NULL
                THEN true ELSE thread.archive_scope_confirmed END,
              updated_at = now()
         FROM closing
        WHERE thread.id = closing.id
      RETURNING thread.*, thread.archive_include_workspace AS include_workspace`,
      [spaceId, sessionId],
    );
    return result.rows.map((row) => ({ ...normalizeReturnedThread(row), include_workspace: row.include_workspace }));
  }

  /**
   * The active Conversation thread of one Agent in one person's own direct
   * conversation (Project or not, never a Room's), locked for a reset.
   */
  async lockDirectConversationAgent(spaceId: string, sessionId: string, agentId: string, userId: string): Promise<{ id: string; dispatch_lock_id: string | null; host_owner_user_id: string | null } | null> {
    const result = await this.db.query<{ id: string; dispatch_lock_id: string | null; host_owner_user_id: string | null }>(
      `SELECT thread.id, thread.dispatch_lock_id, host.owner_user_id AS host_owner_user_id
         FROM host_threads thread
         JOIN sessions conversation ON conversation.id = thread.session_id AND conversation.space_id = thread.space_id
         LEFT JOIN hosts host ON host.id = thread.execution_host_id
        WHERE thread.space_id = $1 AND thread.session_id = $2 AND thread.agent_id = $3
          AND conversation.room_id IS NULL AND conversation.user_id = $4
          AND thread.container_kind = 'conversation' AND thread.delegation_id IS NULL
          AND thread.status IN ('active', 'session_reset')
        LIMIT 1
        FOR UPDATE OF thread`,
      [spaceId, sessionId, agentId, userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * `onlyVendorSessionId`: retire only that session — a check that refused to
   * resume a session it was handed must not clear a newer pointer recorded
   * since; null when the thread no longer points at it.
   */
  async resetConversationAgent(threadId: string, onlyVendorSessionId?: string): Promise<HostThread | null> {
    // A person's reset starts the Agent clean: the last handoff is not
    // carried into the new session either.
    const result = await this.db.query<HostThread>(
      `UPDATE host_threads
          SET status = 'session_reset',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              identity_digest = NULL,
              identity_digest_run_id = NULL,
              context_tokens = NULL,
              context_window_tokens = NULL,
              handoff_artifact_id = NULL,
              updated_at = now()
        WHERE id = $1 AND session_id IS NOT NULL AND agent_id IS NOT NULL
          AND container_kind = 'conversation' AND delegation_id IS NULL
          AND status IN ('active', 'session_reset')
          AND ($2::text IS NULL OR vendor_session_id = $2::text)
        RETURNING ${COLUMNS}`,
      [threadId, onlyVendorSessionId ?? null],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Retire exactly `vendorSessionId` on any thread that still points at it — a conversation, direct, delegation or
   * task thread alike: a session an isolated launch held is never resumed with network (ADR 0036 §11), whichever
   * container it belongs to. Null when the thread no longer points at it (a newer pointer is kept).
   */
  async retireVendorSession(threadId: string, vendorSessionId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `UPDATE host_threads
          SET status = 'session_reset',
              retired_vendor_session_ids = retired_vendor_session_ids || to_jsonb(vendor_session_id),
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              identity_digest = NULL,
              identity_digest_run_id = NULL,
              context_tokens = NULL,
              context_window_tokens = NULL,
              handoff_artifact_id = NULL,
              updated_at = now()
        WHERE id = $1 AND vendor_session_id = $2::text AND status IN ('active', 'session_reset')
        RETURNING ${COLUMNS}`,
      [threadId, vendorSessionId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Exclude `vendorSessionId` from this thread for good: retired with the pointer when the pointer still names it
   * (`retireVendorSession`), otherwise only listed as retired, so a late report of it never becomes the pointer
   * (`recordRunOutcome`) and ambient import keeps telling it from the owner's own history. A newer pointer is kept.
   */
  async excludeVendorSession(threadId: string, vendorSessionId: string): Promise<void> {
    if (await this.retireVendorSession(threadId, vendorSessionId)) return;
    await this.db.query(
      `UPDATE host_threads
          SET retired_vendor_session_ids = retired_vendor_session_ids || to_jsonb($2::text), updated_at = now()
        WHERE id = $1 AND vendor_session_id IS DISTINCT FROM $2::text AND NOT retired_vendor_session_ids ? $2::text`,
      [threadId, vendorSessionId],
    );
  }

  async resetDirectAgent(agentId: string, userId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `UPDATE host_threads
          SET status = 'session_reset',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL, vendor_session_launch_id = NULL, updated_at = now()
        WHERE agent_id = $1 AND container_kind = 'direct'
          AND container_user_id = $2 AND status IN ('active', 'session_reset')
        RETURNING ${COLUMNS}`,
      [agentId, userId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Close a direct-chat thread. `pendingArchive` means there is host state to
   * archive, which is true of every host-bound direct thread: the Agent's
   * runtime profile is archived whether or not the cwd was Rainver's to
   * manage. Whether the workspace goes with it is decided at the request.
   */
  async closeDirectAgent(agentId: string, userId: string, pendingArchive = false): Promise<void> {
    await this.db.query(
      `UPDATE host_threads
          SET status = 'closed',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              pending_archive_at = CASE WHEN $3::boolean THEN COALESCE(pending_archive_at, now()) ELSE pending_archive_at END,
              archive_generation = CASE WHEN $3::boolean AND (pending_archive_at IS NULL OR archive_generation IS NULL)
                                        THEN nextval('managed_workspace_generation_seq') ELSE archive_generation END,
              archive_include_workspace = CASE WHEN $3::boolean AND (pending_archive_at IS NULL OR archive_include_workspace IS NULL)
                                               THEN workspace_mode = 'managed' ELSE archive_include_workspace END,
              archive_scope_confirmed = CASE WHEN $3::boolean AND (pending_archive_at IS NULL OR archive_include_workspace IS NULL)
                                             THEN true ELSE archive_scope_confirmed END,
              updated_at = now()
        WHERE agent_id = $1 AND container_kind = 'direct' AND container_user_id = $2
          AND status <> 'closed'`,
      [agentId, userId, pendingArchive],
    );
  }

  /**
   * Retires every vendor session this Agent has on one host.
   *
   * The other half of `host-state/reset`: the profiles that held those
   * sessions are archived on the machine, so a thread that still believed it
   * could resume `vendor_session_id` would fail on its next turn with the
   * runtime reporting no such conversation. Mark that thread `session_reset`.
   * Keep the retired ids so ambient session import can still tell the Agent's
   * sessions from the owner's own.
   *
   * Two shapes of thread hold this Agent's sessions and they are matched
   * differently. A Conversation or direct thread carries `agent_id` itself. A
   * Task or Automation thread is a Location's and `ck_host_threads_owner`
   * forces its `agent_id` null — but the profile the session lived in is keyed
   * by the Agent that ran there, so the threads to retire are the ones whose
   * **latest** Run was this Agent's: that is the profile the vendor session
   * currently lives in. Matching only on the column would archive a
   * `location` profile and leave its thread resuming into nothing; matching
   * any Run ever would retire a session that now lives in another Agent's
   * profile, which this reset does not touch. A Location thread also carries
   * no `execution_host_id` of its own (`create` leaves it null); its host is
   * the Location's.
   */
  async retireAgentSessionsOnHost(agentId: string, hostId: string): Promise<number> {
    const result = await this.db.query<{ id: string }>(
      `UPDATE host_threads thread
          SET status = 'session_reset',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              handoff_artifact_id = NULL,
              updated_at = now()
        WHERE ${THREAD_ON_HOST_SQL} = $2
          AND thread.status IN ('active', 'session_reset')
          AND (
            thread.agent_id = $1
            OR (thread.agent_id IS NULL AND (
              SELECT r.agent_id FROM runs r
               WHERE r.host_task_thread_id = thread.id
               ORDER BY r.created_at DESC LIMIT 1
            ) = $1)
          )
        RETURNING thread.id`,
      [agentId, hostId],
    );
    // A session a Run of this Agent froze or parked in (`host_thread.runtime_session_id`) but no pointer names — a
    // Task Run waiting for review in the session its launch reported — lives in the same profile, archived with it.
    // Retired on its thread too, so that Run's resume is refused (`networkedResumeVerdict`) instead of handing the
    // CLI a session its profile no longer holds; its record alone no longer vouches for it. Only this Agent's Runs
    // on this Host that may still launch: another Agent's or another Host's parked session keeps its own record.
    // Such a Run may sit on a Location thread whose latest Run is another Agent's; the reset admission locks and
    // checks those threads as well (`agent.host_state.reset` in `hosts/operations.ts`). A park reported after this commits is refused by its
    // launch's reset generation instead (ADR 0036 §15).
    const parkedRetired = await this.db.query<{ id: string }>(
      `WITH parked AS (
         SELECT r.host_task_thread_id AS thread_id,
                jsonb_agg(DISTINCT r.model_override_json #>> '{host_thread,runtime_session_id}') AS ids
           FROM runs r JOIN host_threads thread ON thread.id = r.host_task_thread_id
          WHERE r.agent_id = $1 AND r.status <> ALL($3::text[])
            AND COALESCE(r.model_override_json #>> '{host_thread,runtime_session_id}', '') <> ''
            AND ${THREAD_ON_HOST_SQL} = $2
            AND thread.status IN ('active', 'session_reset')
          GROUP BY r.host_task_thread_id
       )
       UPDATE host_threads thread
          SET retired_vendor_session_ids = thread.retired_vendor_session_ids || (
                SELECT jsonb_agg(session.value) FROM jsonb_array_elements_text(parked.ids) AS session(value)
                 WHERE NOT thread.retired_vendor_session_ids ? session.value),
              updated_at = now()
         FROM parked
        WHERE thread.id = parked.thread_id
          AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(parked.ids) AS session(value)
                       WHERE NOT thread.retired_vendor_session_ids ? session.value)
        RETURNING thread.id`,
      [agentId, hostId, [...HARD_TERMINAL_RUN_STATUSES]],
    );
    // Every thread this reset retired something on, counted once.
    return new Set([...result.rows, ...parkedRetired.rows].map((row) => row.id)).size;
  }

  /**
   * Retire a Location thread's ACP session before changing its Agent or
   * Runtime Profile. Vendor sessions are scoped to that execution identity;
   * resuming one from a different identity would fail later inside the runtime.
   */
  async resetLocationSession(threadId: string): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET status = 'session_reset',
              retired_vendor_session_ids = CASE WHEN vendor_session_id IS NULL THEN retired_vendor_session_ids ELSE retired_vendor_session_ids || to_jsonb(vendor_session_id) END,
              vendor_session_id = NULL,
              vendor_session_launch_id = NULL,
              updated_at = now()
        WHERE id = $1 AND agent_id IS NULL AND container_kind IS DISTINCT FROM 'direct'
          AND container_kind IS DISTINCT FROM 'conversation'
          AND status IN ('active', 'session_reset')`,
      [threadId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  /**
   * Host state a reconnecting daemon still owes an archive for.
   *
   * Covers a Conversation pinned to a registered WorkspaceLocation, not only
   * `workspace_mode = 'managed'`. That Conversation has no Rainver-managed
   * cwd, and it still has the Agent's runtime profile on that machine.
   * Leaving the profile behind leaks it. `include_workspace` is the cwd scope
   * the intent fixed when it committed — null only for one committed before
   * that was recorded, which its first send fixes.
   */
  /** `withUnfenced`: also threads whose archive was once sent without an identity (`archive_unfenced_at`), for the launch barriers. */
  async listPendingManagedWorkspaceArchives(hostId: string, agentId: string | null = null, withUnfenced = false): Promise<Array<{
    id: string;
    space_id:string|null;execution_workspace_json:{id:string;generation:number;profile_container_id?:string}|null;
    agent_id: string;
    container_kind: "direct" | "conversation";
    container_id: string;
    include_workspace: boolean | null;
    pending: boolean;
    unfenced: boolean;
  }>> {
    const result = await this.db.query<{
      id: string;
    space_id:string|null;execution_workspace_json:{id:string;generation:number;profile_container_id?:string}|null;
      agent_id: string;
      container_kind: "direct" | "conversation";
      container_id: string;
      include_workspace: boolean | null;
      pending: boolean;
      unfenced: boolean;
    }>(
      `SELECT thread.id,thread.space_id,thread.execution_workspace_json,thread.agent_id, thread.container_kind,
              CASE WHEN thread.container_kind = 'direct' THEN thread.container_user_id
                   ELSE thread.session_id END AS container_id,
              thread.archive_include_workspace AS include_workspace,
              thread.pending_archive_at IS NOT NULL AS pending, thread.archive_unfenced_at IS NOT NULL AS unfenced
         FROM host_threads thread
        WHERE thread.execution_host_id = $1
          AND (thread.pending_archive_at IS NOT NULL OR ($3::boolean AND thread.archive_unfenced_at IS NOT NULL)) AND thread.status = 'closed'
          AND thread.agent_id IS NOT NULL AND thread.container_kind IN ('direct', 'conversation')
          AND ($2::varchar IS NULL OR thread.agent_id = $2::varchar)
        ORDER BY thread.archive_generation NULLS FIRST, thread.id`,
      [hostId, agentId, withUnfenced],
    );
    return result.rows.filter((row) => Boolean(row.container_id));
  }

  /** Settles the archive intent; with a generation, only that intent, never a newer one. */
  async acknowledgeManagedWorkspaceArchive(threadId: string, generation: number | null = null): Promise<void> {
    await this.db.query(
      `UPDATE host_threads SET pending_archive_at = NULL, updated_at = now()
        WHERE id = $1 AND status = 'closed' AND ($2::bigint IS NULL OR archive_generation = $2::bigint)`,
      [threadId, generation],
    );
  }

  async listVendorSessionIds(input: {
    workspaceLocationId: string;
    runtimeKey: string;
    runtimeInstallation: string;
  }): Promise<Set<string>> {
    const result = await this.db.query<{ vendor_session_id: string }>(
      `SELECT vendor_session_id
         FROM host_threads
        WHERE (workspace_location_id = $1 OR workspace_location_id IS NULL)
          AND runtime_key = $2
          AND runtime_installation = $3
          AND vendor_session_id IS NOT NULL
       UNION
       SELECT retired.value AS vendor_session_id
         FROM host_threads
         CROSS JOIN LATERAL jsonb_array_elements_text(retired_vendor_session_ids) AS retired(value)
        WHERE (workspace_location_id = $1 OR workspace_location_id IS NULL)
          AND runtime_key = $2
          AND runtime_installation = $3
       UNION
       -- A session a Run of these threads froze or parked in (host_thread.runtime_session_id) is the Agent's even
       -- when no pointer or retirement names it yet — a park whose retirement a later reset or report decides
       -- (ADR 0036 §16) — so it is never imported as the owner's own history.
       SELECT r.model_override_json #>> '{host_thread,runtime_session_id}' AS vendor_session_id
         FROM host_threads thread
         JOIN runs r ON r.host_task_thread_id = thread.id
        WHERE (thread.workspace_location_id = $1 OR thread.workspace_location_id IS NULL)
          AND thread.runtime_key = $2
          AND thread.runtime_installation = $3
          AND COALESCE(r.model_override_json #>> '{host_thread,runtime_session_id}', '') <> ''`,
      [input.workspaceLocationId, input.runtimeKey, input.runtimeInstallation],
    );
    return new Set(result.rows.map((row) => row.vendor_session_id));
  }

  /** Unscoped lookup for server-side callers that already have a trusted thread id (queue advancement, not request handling). */
  async getById(threadId: string): Promise<HostThread | null> {
    const result = await this.db.query<HostThread>(
      `SELECT ${COLUMNS} FROM host_threads WHERE id = $1 LIMIT 1`,
      [threadId],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Records what a finished Run says about the thread's vendor session,
   * identity, standing context and occupancy. False when that is not the
   * thread's latest word: a newer Run already reported, a handoff rotated the
   * session, or another turn holds the thread. It never touches the dispatch
   * claim — releasing the Run's own claim is `settleRunOutcome`'s, which
   * applies whether or not this outcome is recorded.
   */
  async recordRunOutcome(
    threadId: string,
    input: {
      lastRunId: string;
      vendorSessionId: string | null;
      sessionReset: boolean;
      /**
       * Whether the Run's prompt reached the runtime and the turn completed.
       * The vendor session has received what it was dispatched with only then.
       */
      landed?: boolean;
      /** The identity digest the Run was dispatched with, and whether its block was in the prompt. */
      identity?: { digest: string; sent: boolean } | null;
      /** The standing Runtime Context digest the Run was dispatched with, and whether those items were delivered. */
      standing?: { digest: string; sent: boolean } | null;
      /** Context occupancy the runtime reported at the end of the Run. */
      contextWindow?: { used: number; size: number } | null;
    },
  ): Promise<boolean> {
    // A reset clears the stale vendor session id. Do not COALESCE-preserve
    // it. Every later dispatch would retry the same broken `--resume <id>`
    // instead of starting fresh, which is what `session_reset` means.
    //
    // The identity digest is recorded here and nowhere else: only a Run that
    // carried the block and landed may say the session holds it, so a
    // dispatch that never reached the runtime can never withhold the Agent's
    // identity from the next turn. A vendor session that changed under a Run
    // which did not carry the block holds no identity at all, so the digest
    // is cleared and the next turn sends it again. So is one whose reported
    // occupancy fell between two of its own turns: the vendor compacted it,
    // and may have summarized the standing context away.
    //
    // A Run that reports on a session this thread has since retired — it was
    // dispatched before a rotation or reset and ran after it (held for the
    // subscription window, say) — says nothing about the thread's current
    // session and must not bring the retired one back: only its last Run is
    // recorded.
    //
    // So must a Run whose launch predates a reset of its Agent's state on that
    // launch's Host (ADR 0036 §15) — a Run the reset admitted, waiting for
    // review or already ended, whose launch reported after the reset: whatever
    // session it names lives in a profile the reset archived. That session is
    // retired here too, as the reset retires what it saw.
    if (input.vendorSessionId) {
      const stale = await this.db.query(
        `UPDATE host_threads thread
            SET retired_vendor_session_ids = thread.retired_vendor_session_ids || to_jsonb($2::text), updated_at = now()
          WHERE thread.id = $1 AND NOT thread.retired_vendor_session_ids ? $2::text
            AND EXISTS (SELECT 1 FROM (
                  SELECT attempt.launch_isolation_json, attempt.created_at, reporting.agent_id
                    FROM run_attempts attempt
                    JOIN runs reporting ON reporting.id = attempt.run_id AND reporting.space_id = attempt.space_id
                   WHERE attempt.run_id = $3::varchar AND attempt.launch_id IS NOT NULL
                     AND reporting.host_task_thread_id = thread.id
                   ORDER BY attempt.attempt_number DESC LIMIT 1) latest
                 WHERE ${launchRecordResetSql("latest.launch_isolation_json", "latest.agent_id", "latest.created_at")})`,
        [threadId, input.vendorSessionId, input.lastRunId],
      );
      const retired = (stale.rowCount ?? 0) > 0 ? stale : await this.db.query(
        `SELECT 1 FROM host_threads WHERE id = $1 AND retired_vendor_session_ids ? $2`,
        [threadId, input.vendorSessionId],
      );
      if ((retired.rowCount ?? 0) > 0) {
        input = { lastRunId: input.lastRunId, vendorSessionId: null, sessionReset: false, landed: false, identity: null, standing: null, contextWindow: null };
      }
    }
    const identitySent = Boolean(input.identity?.sent && input.landed && !input.sessionReset);
    const standingSent = Boolean(input.standing?.sent && input.landed && !input.sessionReset);
    const recorded = await this.db.query(
      `UPDATE host_threads
          SET last_run_id = $2::varchar,
              retired_vendor_session_ids = CASE
                WHEN $4::boolean AND vendor_session_id IS NOT NULL THEN retired_vendor_session_ids || to_jsonb(vendor_session_id)
                WHEN NOT $4::boolean AND $3::varchar IS NOT NULL AND vendor_session_id IS NOT NULL AND vendor_session_id <> $3::varchar
                  THEN retired_vendor_session_ids || to_jsonb(vendor_session_id)
                ELSE retired_vendor_session_ids END,
              identity_digest = CASE
                WHEN $4::boolean THEN NULL
                WHEN ${COMPACTED_SQL} THEN NULL
                WHEN $5::boolean THEN $6::varchar
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE identity_digest END,
              identity_digest_run_id = CASE
                WHEN $4::boolean THEN NULL
                WHEN ${COMPACTED_SQL} THEN NULL
                WHEN $5::boolean THEN $2::varchar
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE identity_digest_run_id END,
              standing_digest = CASE
                WHEN $4::boolean THEN NULL
                WHEN ${COMPACTED_SQL} THEN NULL
                WHEN $9::boolean THEN $10::varchar
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE standing_digest END,
              standing_digest_run_id = CASE
                WHEN $4::boolean THEN NULL
                WHEN ${COMPACTED_SQL} THEN NULL
                WHEN $9::boolean THEN $2::varchar
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE standing_digest_run_id END,
              context_tokens = CASE
                WHEN $4::boolean THEN NULL
                WHEN $7::integer IS NOT NULL THEN $7::integer
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE context_tokens END,
              context_window_tokens = CASE
                WHEN $4::boolean THEN NULL
                WHEN $8::integer IS NOT NULL THEN $8::integer
                WHEN $3::varchar IS NOT NULL AND vendor_session_id IS DISTINCT FROM $3::varchar THEN NULL
                ELSE context_window_tokens END,
              vendor_session_id = CASE WHEN $4::boolean THEN NULL ELSE COALESCE($3::varchar, vendor_session_id) END,
              -- The launch that reported the session the pointer now names: the reporting
              -- Run's latest launched attempt on this thread, or none (a session no
              -- recorded launch of this thread vouches for). Bound in this statement, so
              -- pointer and binding never disagree; kept while the pointer is kept.
              vendor_session_launch_id = CASE
                WHEN $4::boolean THEN NULL
                WHEN $3::varchar IS NOT NULL THEN (
                  SELECT attempt.launch_id FROM run_attempts attempt
                    JOIN runs reporting ON reporting.id = attempt.run_id AND reporting.space_id = attempt.space_id
                   WHERE attempt.run_id = $2::varchar AND attempt.launch_id IS NOT NULL
                     AND reporting.host_task_thread_id = host_threads.id
                   ORDER BY attempt.attempt_number DESC LIMIT 1)
                ELSE vendor_session_launch_id END,
              handoff_artifact_id = CASE
                WHEN $4::boolean OR ($3::varchar IS NOT NULL AND $3::varchar IS DISTINCT FROM vendor_session_id)
                  THEN NULL
                ELSE handoff_artifact_id END,
              status = CASE WHEN $4::boolean THEN 'session_reset' ELSE 'active' END,
              updated_at = now()
        WHERE id = $1 AND status <> 'closed'
          AND (dispatch_lock_id IS NULL OR dispatch_lock_id = $2::varchar)
          -- Replaying an old settlement must not replace a newer turn's
          -- session, identity or context occupancy after its claim released.
          AND NOT EXISTS (
            SELECT 1 FROM runs current_run JOIN runs reported_run ON reported_run.id = $2::varchar
             WHERE current_run.id = host_threads.last_run_id
               AND current_run.id <> reported_run.id
               AND current_run.created_at >= reported_run.created_at
          )
          -- A handoff turn whose document rotated this thread (the rotation
          -- runs where the next turn is admitted, which usually comes first)
          -- reports on a session that is already retired, however late its
          -- outcome arrives; it must never write that session back.
          AND NOT EXISTS (
            SELECT 1 FROM artifacts handoff
             WHERE handoff.id = host_threads.handoff_artifact_id AND handoff.run_id = $2::varchar
          )`,
      [
        threadId,
        input.lastRunId,
        input.vendorSessionId,
        input.sessionReset,
        identitySent,
        identitySent ? input.identity!.digest : null,
        input.contextWindow?.used ?? null,
        input.contextWindow?.size ?? null,
        standingSent,
        standingSent ? input.standing!.digest : null,
      ],
    );
    return recorded.rowCount === 1;
  }

  /**
   * Settles a finished Run on its thread: two obligations decided separately.
   * Locks are taken Run row first (FOR SHARE), then the thread row — the order
   * quota admission takes them — so a Supervisor successor attempt (which
   * moves the Run back to queued) cannot interleave.
   * - Nothing is written unless the Run, under that lock, is hard terminal and
   *   on this thread. Then the outcome is written only when it is the
   *   thread's latest word (`recordRunOutcome`); a refused outcome does not
   *   affect the claim.
   * - A Run whose last launch was interrupted (a subscription limit, a server
   *   restart) and that ended before another one reports no session of its own:
   *   the session and occupancy recorded then are its outcome. Not `landed`:
   *   the next turn sends the Agent's identity again.
   * - The Run's own dispatch claim (`dispatch_lock_id` = its id, on its own
   *   thread) is released only while the Run is hard terminal. Another Run's
   *   claim, a pending admission nonce, or a claim the Run holds while not
   *   ended is never touched.
   * Call inside a transaction.
   */
  async settleRunOutcome(
    threadId: string,
    input: Parameters<PgHostThreadRepository["recordRunOutcome"]>[1],
  ): Promise<{ outcome_recorded: boolean; claim: "released" | "not_held" | "run_not_terminal" }> {
    const run = await this.db.query<{
      status: string; handoff_candidate: string | null; parked_session: string | null; wechat_reply: boolean;
      model_override_json: unknown; interrupted: boolean;
    }>(
      `SELECT status, model_override_json, ${lastLaunchInterruptedSql("runs")} AS interrupted, model_override_json->'host_thread'->>'handoff_candidate' AS handoff_candidate,
              model_override_json->'host_thread'->>'runtime_session_id' AS parked_session,
              (model_override_json->'wechat_reply' = 'true'::jsonb
                AND model_override_json->'wechat_personal_reply' IS DISTINCT FROM 'true'::jsonb) AS wechat_reply
         FROM runs WHERE id = $1 AND host_task_thread_id = $2 FOR SHARE`,
      [input.lastRunId, threadId],
    );
    // Refused before any write: a Run that is not ended (a Supervisor successor
    // attempt queued it again) or not on this thread says nothing about the
    // thread now — a terminal snapshot taken earlier must not leave its session,
    // identity or occupancy behind.
    if (!run.rows[0] || !(HARD_TERMINAL_RUN_STATUSES as readonly string[]).includes(run.rows[0].status)) {
      return { outcome_recorded: false, claim: await this.holdsDispatchClaim(threadId, input.lastRunId) ? "run_not_terminal" : "not_held" };
    }
    const thread = await this.db.query<{
      status: string; vendor_session_id: string | null; handoff_artifact_id: string | null; dispatch_lock_id: string | null;
    }>(
      `SELECT status, vendor_session_id, handoff_artifact_id, dispatch_lock_id
         FROM host_threads WHERE id = $1 FOR UPDATE`,
      [threadId],
    );
    const current = thread.rows[0];
    const interruption = run.rows[0].interrupted ? runInterruption(run.rows[0].model_override_json) : null;
    if (interruption && !input.vendorSessionId && !input.sessionReset) {
      input = { ...input, vendorSessionId: interruption.session_id, contextWindow: interruption.context_window, landed: false };
    }
    const pendingHandoff = current?.status === "session_reset"
      && current.vendor_session_id !== null && current.handoff_artifact_id !== null;
    let outcomeRecorded = false;
    const candidate = run.rows[0].handoff_candidate;
    const wechatReply = run.rows[0].wechat_reply === true;
    if (!wechatReply && !pendingHandoff && !candidate) {
      outcomeRecorded = await this.recordRunOutcome(threadId, input);
    } else if (!wechatReply && pendingHandoff && current.handoff_artifact_id === candidate && current.dispatch_lock_id === input.lastRunId) {
      if (input.landed && input.vendorSessionId && input.vendorSessionId !== current.vendor_session_id) {
        outcomeRecorded = await this.recordRunOutcome(threadId, input);
      } else {
        // Only the candidate's own terminal Run may cancel the handoff.
        // Its session and context observations do not belong to the old session.
        await this.db.query(
          `UPDATE host_threads SET status = 'active', handoff_artifact_id = NULL, updated_at = now()
            WHERE id = $1 AND dispatch_lock_id = $2`,
          [threadId, input.lastRunId],
        );
        outcomeRecorded = true;
      }
    }
    const discardedSession = input.vendorSessionId ?? run.rows[0].parked_session;
    if (discardedSession && (wechatReply || (candidate && (!outcomeRecorded || !input.landed)))) {
      // Failed and superseded candidates still belong to Rainver. Exclude
      // their vendor history from ambient workspace imports.
      await this.db.query(
        `UPDATE host_threads
            SET retired_vendor_session_ids = retired_vendor_session_ids || to_jsonb($2::text)
          WHERE id = $1 AND vendor_session_id IS DISTINCT FROM $2
            AND NOT retired_vendor_session_ids ? $2`,
        [threadId, discardedSession],
      );
    }
    const released = await this.db.query(
      `UPDATE host_threads SET dispatch_lock_id = NULL, updated_at = now()
        WHERE id = $1 AND dispatch_lock_id = $2`,
      [threadId, input.lastRunId],
    );
    return { outcome_recorded: outcomeRecorded, claim: (released.rowCount ?? 0) > 0 ? "released" : "not_held" };
  }

  /** Whether the Run still holds this thread's dispatch claim. */
  async holdsDispatchClaim(threadId: string, runId: string): Promise<boolean> {
    const held = await this.db.query(
      `SELECT 1 FROM host_threads WHERE id = $1 AND dispatch_lock_id = $2`,
      [threadId, runId],
    );
    return (held.rowCount ?? 0) > 0;
  }

  /** Stage a fresh turn from the summary, retaining the current session until it lands. */
  async stageHandoff(threadId: string, handoffArtifactId: string, sourceVendorSessionId: string, dispatchClaim: string | null = null, waitingRunId: string | null = null): Promise<boolean> {
    const result = await this.db.query(
      `UPDATE host_threads
          SET status = 'session_reset', handoff_artifact_id = $2, updated_at = now()
        WHERE id = $1 AND status IN ('active', 'session_reset')
          AND dispatch_lock_id IS NOT DISTINCT FROM $5::varchar AND vendor_session_id = $3
          AND NOT EXISTS (
            SELECT 1 FROM runs existing
             WHERE existing.host_task_thread_id = host_threads.id
               AND NOT (existing.status = ANY($4::text[]))
               AND NOT (existing.id IS NOT DISTINCT FROM $6::varchar AND existing.status = 'waiting_for_dependency')
          )`,
      [threadId, handoffArtifactId, sourceVendorSessionId, HARD_TERMINAL_RUN_STATUSES, dispatchClaim, waitingRunId],
    );
    return (result.rowCount ?? 0) > 0;
  }

}
