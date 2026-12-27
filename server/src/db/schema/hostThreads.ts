import { pgTable, pgSequence, index, uniqueIndex, check, foreignKey, varchar, timestamp, jsonb, integer, bigint, boolean, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { hosts } from "./hosts.js";
import type { TableRef } from "./_types.js";

/**
 * A host thread pins a conversation to one WorkspaceLocation. The vendor CLI's
 * session store lives on that Location's disk, so continuity cannot cross
 * Locations. The first dispatch in a thread starts a fresh vendor session; a
 * follow-up dispatch passes this thread's id and resumes `vendor_session_id`.
 * `status` flips to `session_reset` when the daemon reports the vendor
 * session is gone and the run starts fresh. The UI surfaces this. Do not
 * silently resume into a new, unrelated session.
 *
 * `task_id` stays nullable. A Task-shaped row may carry it; direct and
 * Conversation-shaped rows carry their own container identity. Do not require
 * `task_id`: existing rows omit it, and their messages remain the recoverable
 * link. Do not add a second session table. The `host_task_thread_id` columns
 * on messages, events, and runs are the run-side thread reference.
 * Conversation rows are keyed by `(session_id, agent_id)` and never by Room.
 * Room membership is derived through `sessions`.
 */
export function defineHostThreads(refs: {
	runDelegations: TableRef<"run_delegations", "id" | "spaceId">;
	workspaceLocations: TableRef<"workspace_locations", "executionHostId" | "id">;
	tasks: TableRef<"tasks", "id">;
	sessions: TableRef<"sessions", "id" | "spaceId">;
	agents: TableRef<"agents", "id" | "spaceId">;
	artifacts: TableRef<"artifacts", "id">;
}) {
	/**
	 * Orders managed-workspace archive and restore intents across every target.
	 * A Host refuses an operation older than the newest it admitted for the same
	 * Agent × container, so a late archive cannot undo a later restore.
	 */
	const managedWorkspaceGenerationSeq = pgSequence("managed_workspace_generation_seq");

	const hostThreads = pgTable("host_threads", {
	 executionWorkspaceJson:jsonb("execution_workspace_json"),
	 delegationId:varchar("delegation_id",{length:36}),
		id: varchar({ length: 36 }).primaryKey().notNull(),
		spaceId: varchar("space_id", { length: 36 }),
		executionHostId: varchar("execution_host_id", { length: 36 }),
		workspaceLocationId: varchar("workspace_location_id", { length: 36 }),
		workspaceMode: varchar("workspace_mode", { length: 16 }).notNull().default('location'),
		taskId: varchar("task_id", { length: 36 }),
		sessionId: varchar("session_id", { length: 36 }),
		agentId: varchar("agent_id", { length: 36 }),
		containerKind: varchar("container_kind", { length: 16 }),
		containerUserId: varchar("container_user_id", { length: 36 }),
		runtimeKey: varchar("runtime_key", { length: 64 }).notNull(),
		// Which copy of the runtime on the host this thread runs on — `own` (the
		// machine's PATH install) or `managed:<version>`. Pinned like
		// `runtime_key`: own and managed have separate login state. Within the same
		// Host/runtime, healthy managed upgrades/rollback retain HOME and update
		// live bindings; each Run still records its exact installation version.
		runtimeInstallation: varchar("runtime_installation", { length: 64 }).default('own').notNull(),
		vendorSessionId: varchar("vendor_session_id", { length: 256 }),
		// The `run_attempts.launch_id` of the launch that reported the current
		// `vendor_session_id`, set in the same statement as the pointer and cleared
		// with it. A conversation that may hold sensitive data (ADR 0032) resumes
		// the pointer only when this launch was isolated in its current profile;
		// null (no recorded launch, or a pointer from before this column) never
		// resumes there.
		vendorSessionLaunchId: varchar("vendor_session_launch_id", { length: 36 }),
		lastRunId: varchar("last_run_id", { length: 36 }),
		lastSessionId: varchar("last_session_id", { length: 36 }),
		// This token is claimed before a Run exists and replaced with that Run's id
		// before commit, so two dispatches cannot concurrently use one vendor
		// session or overwrite its continuity state.
		dispatchLockId: varchar("dispatch_lock_id", { length: 36 }),
		// Every vendor session this thread has moved on from (reset, close, or a
		// broken resume). Ambient import uses this list to tell the Agent's
		// earlier sessions from the owner's own history on the same host.
		// `vendor_session_id` is cleared at those moments. Do not drop this list.
		retiredVendorSessionIds: jsonb("retired_vendor_session_ids").default([]).notNull(),
		status: varchar({ length: 24 }).notNull().default('active'),
		// sha256 of the identity block + Room execution rules this thread's vendor
		// session last received, and the Run that delivered it. Written only by the
		// terminal outcome of a Run that reached the runtime, so a dispatch that
		// never landed can never mark the block as sent; cleared whenever the
		// vendor session is replaced.
		identityDigest: varchar("identity_digest", { length: 64 }),
		identityDigestRunId: varchar("identity_digest_run_id", { length: 36 }),
		// sha256 over the source refs of the standing Runtime Context items (Agent
		// instruction version, Project Instruction and Brief versions, bound Skill
		// versions, Room identity) this thread's vendor session last received, and
		// the Run that delivered them. Same discipline as the identity digest: a
		// resumed session is sent those items again only when this differs.
		standingDigest: varchar("standing_digest", { length: 64 }),
		standingDigestRunId: varchar("standing_digest_run_id", { length: 36 }),
		// How full the vendor session's context was when this thread's last Run
		// ended, and the window it was measured against — both as the runtime
		// reported them (ACP `usage_update`). Drive handoff rotation before the
		// vendor's own compaction; null when the runtime reports no occupancy.
		contextTokens: integer("context_tokens"),
		contextWindowTokens: integer("context_window_tokens"),
		// The Agent-written handoff document the current vendor session was
		// seeded from after a rotation.
		handoffArtifactId: varchar("handoff_artifact_id", { length: 36 }),
		createdByUserId: varchar("created_by_user_id", { length: 36 }).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
		pendingArchiveAt: timestamp("pending_archive_at", { withTimezone: true, mode: 'string' }),
		// Generation of the pending archive intent (managed_workspace_generation_seq),
		// assigned when the intent commits and reused by every retry of it.
		archiveGeneration: bigint("archive_generation", { mode: "number" }),
		// Whether that archive intent also takes the shared cwd, fixed with its
		// generation: every send of the operation carries the same meaning.
		archiveIncludeWorkspace: boolean("archive_include_workspace"),
		// True only when this release fixed that value as the intent committed, so
		// every send carried it. False for one inferred afterwards (an intent from
		// before the column, whose earlier sends chose per send): the Host's
		// journal, not the inference, is then what the operation already is.
		archiveScopeConfirmed: boolean("archive_scope_confirmed").default(false).notNull(),
		// Set when an archive of this thread was sent without an identity (a Host
		// that cannot journal or fence it): a copy may still be in flight, so no
		// launch on that profile or cwd proceeds until the Host reports the fencing
		// capability (an upgraded process), whatever the acknowledgement said.
		archiveUnfencedAt: timestamp("archive_unfenced_at", { withTimezone: true, mode: 'string' }),
	},(table): PgTableExtraConfigValue[] => [
		uniqueIndex("uq_host_threads_delegation_active").on(table.delegationId).where(sql`delegation_id IS NOT NULL AND status IN ('active', 'session_reset')`),
	 foreignKey({columns:[table.delegationId,table.spaceId],foreignColumns:[refs.runDelegations().id,refs.runDelegations().spaceId]}).onDelete("cascade"),
	 check("ck_host_threads_delegation",sql`delegation_id IS NULL OR (container_kind='conversation' AND workspace_mode='location')`),
	 index("ix_host_threads_workspace_location_id").using("btree", table.workspaceLocationId.asc().nullsLast()),
		index("ix_host_threads_workspace_mode").using("btree", table.workspaceMode.asc().nullsLast()),
		index("ix_host_threads_session_id").on(table.spaceId, table.sessionId),
		uniqueIndex("uq_host_threads_conversation_agent_active")
			.on(table.sessionId, table.agentId)
			.where(sql`container_kind = 'conversation' AND status IN ('active', 'session_reset') AND session_id IS NOT NULL AND delegation_id IS NULL`),
		uniqueIndex("uq_host_threads_direct_agent_user_active")
			.on(table.agentId, table.containerUserId)
			.where(sql`status IN ('active', 'session_reset')`),
		foreignKey({
				columns: [table.executionHostId],
				foreignColumns: [hosts.id],
				name: "host_threads_execution_host_id_fkey"
			}),
		foreignKey({
				columns: [table.workspaceLocationId],
				foreignColumns: [refs.workspaceLocations().id],
				name: "host_threads_workspace_location_id_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.workspaceLocationId, table.executionHostId],
				foreignColumns: [refs.workspaceLocations().id, refs.workspaceLocations().executionHostId],
				name: "host_threads_workspace_location_host_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.taskId],
				foreignColumns: [refs.tasks().id],
				name: "host_threads_task_id_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.sessionId, table.spaceId],
				foreignColumns: [refs.sessions().id, refs.sessions().spaceId],
				name: "host_threads_session_space_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.agentId, table.spaceId],
				foreignColumns: [refs.agents().id, refs.agents().spaceId],
				name: "host_threads_agent_space_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.agentId],
				foreignColumns: [refs.agents().id],
				name: "host_threads_agent_id_fkey"
			}),
		foreignKey({
				columns: [table.handoffArtifactId],
				foreignColumns: [refs.artifacts().id],
				name: "host_threads_handoff_artifact_id_fkey"
			}).onDelete("set null"),
		check("ck_host_threads_workspace_mode", sql`workspace_mode IN ('location', 'managed') AND (workspace_mode <> 'location' OR workspace_location_id IS NOT NULL) AND (workspace_mode <> 'managed' OR workspace_location_id IS NULL)`),
		check("ck_host_threads_owner", sql`
		(workspace_location_id IS NOT NULL AND session_id IS NULL AND agent_id IS NULL AND container_kind IS NULL AND container_user_id IS NULL)
		OR (task_id IS NULL AND session_id IS NULL AND agent_id IS NOT NULL AND container_kind = 'direct' AND container_user_id IS NOT NULL)
		OR (task_id IS NULL AND session_id IS NOT NULL AND space_id IS NOT NULL AND execution_host_id IS NOT NULL AND agent_id IS NOT NULL AND container_kind = 'conversation' AND container_user_id IS NULL)
	`),
		check("ck_host_threads_container_kind", sql`container_kind IS NULL OR container_kind IN ('direct', 'conversation')`),
		check("ck_host_threads_status", sql`status IN ('active', 'session_reset', 'closed')`),
		check("ck_host_threads_retired_sessions_array", sql`jsonb_typeof(retired_vendor_session_ids) = 'array'`),
	]);

	return { managedWorkspaceGenerationSeq, hostThreads };
}
