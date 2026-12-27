import { pgTable, index, uniqueIndex, check, foreignKey, varchar, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import { projects } from "./coreSchemaTables.js";

/**
 * A person's explicit offer of one of their own connected resources to a Project (ADR 0039 §2): a Gmail mailbox for
 * application updates, or a Project Source for Project topics, Project monitoring and processing rules. Only the resource's owner writes, changes or revokes
 * it; Project membership never creates or widens one. Within its scope any number of the Project's tasks reuse it
 * without asking the owner again; outside it the request goes to the owner (`project_resource_request`).
 *
 * - `member_scope`: `current` — the Project's writers when it was granted (`member_user_ids`); `future` — every
 *   current and later writer (`member_user_ids` NULL); `selected` — only the listed people. Joining a Project never
 *   adds anyone to `current` or `selected`.
 * - `task_ids`: when set, a use must name one of these Project board Tasks. `read_scope`, `outputs`: what a use may
 *   read and write (the kind's own vocabulary, checked by its adapter). `max_tasks`, `max_runs_per_day`: usage caps
 *   checked when a task is created and when it runs. `expires_at`: it admits nothing afterwards.
 * - `resource_generation`: the resource's generation when granted (a Gmail connection's generation, a Source's
 *   `access_revision`): a reconnect or a changed Source admits nothing under the earlier grant.
 * - `execution`: what the owner chose to run its tasks with (Gmail: the Agent and confirmed runtime binding in the
 *   owner's private execution conversation), so a collaborator never chooses the owner's runtime.
 *
 * Rows are never deleted while the Project exists: revoking, expiring or ending keeps the history (`status`, `end_reason`).
 */
export const projectResourceGrants = pgTable("project_resource_grants", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	resourceKind: varchar("resource_kind", { length: 32 }).notNull(),
	resourceId: varchar("resource_id", { length: 36 }).notNull(),
	resourceGeneration: integer("resource_generation").notNull(),
	purposes: varchar({ length: 32 }).array().notNull(),
	memberScope: varchar("member_scope", { length: 16 }).notNull(),
	memberUserIds: varchar("member_user_ids", { length: 36 }).array(),
	taskIds: varchar("task_ids", { length: 36 }).array(),
	readScope: jsonb("read_scope").default({}).notNull(),
	outputs: varchar({ length: 32 }).array(),
	maxTasks: integer("max_tasks"),
	maxRunsPerDay: integer("max_runs_per_day"),
	execution: jsonb("execution"),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: "string" }),
	status: varchar({ length: 16 }).default("active").notNull(),
	endReason: varchar("end_reason", { length: 64 }),
	endedAt: timestamp("ended_at", { withTimezone: true, mode: "string" }),
	endedByUserId: varchar("ended_by_user_id", { length: 36 }),
	/** The owner's card it was accepted on (`project_resource_grant`), or null for a direct save in the Project settings. */
	proposalId: varchar("proposal_id", { length: 36 }),
	revision: integer().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_resource_grants_project").on(table.spaceId, table.projectId, table.status),
	index("ix_project_resource_grants_owner").on(table.spaceId, table.ownerUserId, table.status),
	// One live offer per resource and Project: a change is an edit of it, never a second scope beside it.
	uniqueIndex("uq_project_resource_grants_live").on(table.projectId, table.resourceKind, table.resourceId).where(sql`status = 'active'`),
	uniqueIndex("uq_project_resource_grants_proposal").on(table.proposalId).where(sql`proposal_id IS NOT NULL`),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "project_resource_grants_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_resource_grants_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "project_resource_grants_owner_user_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.endedByUserId], foreignColumns: [users.id], name: "project_resource_grants_ended_by_user_id_fkey" }).onDelete("set null"),
	check("ck_project_resource_grants_kind", sql`resource_kind IN ('gmail_mailbox', 'source_connection')`),
	check("ck_project_resource_grants_purposes", sql`cardinality(purposes) BETWEEN 1 AND 4 AND purposes <@ ARRAY['application_update', 'project_topic', 'project_monitoring', 'processing_rule']::varchar[]`),
	check("ck_project_resource_grants_member_scope", sql`(member_scope = 'future' AND member_user_ids IS NULL) OR (member_scope IN ('current', 'selected') AND member_user_ids IS NOT NULL AND cardinality(member_user_ids) <= 200)`),
	check("ck_project_resource_grants_tasks", sql`task_ids IS NULL OR cardinality(task_ids) BETWEEN 1 AND 50`),
	check("ck_project_resource_grants_read_scope", sql`jsonb_typeof(read_scope) = 'object'`),
	check("ck_project_resource_grants_outputs", sql`outputs IS NULL OR cardinality(outputs) BETWEEN 1 AND 16`),
	check("ck_project_resource_grants_limits", sql`(max_tasks IS NULL OR max_tasks BETWEEN 1 AND 100) AND (max_runs_per_day IS NULL OR max_runs_per_day BETWEEN 1 AND 1000)`),
	check("ck_project_resource_grants_generation", sql`resource_generation >= 0`),
	check("ck_project_resource_grants_status", sql`status IN ('active', 'revoked', 'expired', 'ended')`),
	check("ck_project_resource_grants_ended", sql`(status = 'active') = (ended_at IS NULL) AND (status = 'active' OR end_reason IS NOT NULL)`),
	check("ck_project_resource_grants_end_reason", sql`end_reason IS NULL OR end_reason ~ '^[a-z_]{1,64}$'`),
	check("ck_project_resource_grants_revision", sql`revision >= 0`),
]);

/**
 * One task that uses a grant (ADR 0039 §2–3): a Gmail application update set up by a Project writer under the
 * mailbox owner's grant, a Project topic's binding of the owner's Source, a Project information monitoring on it
 * (`project_monitoring`, subject the monitoring) or a processing rule on one of its collections
 * (`source_processing_rule`, subject the rule). Each is independent (its own schedule
 * and state in its domain table); this row records who is responsible for it (whose Project write authority it needs
 * at every run), which board Task it serves (when the grant names Tasks), the outputs it was set up for, and — when the
 * use was outside the grant's scope — the owner's approved request (`request_proposal_id`).
 */
export const projectResourceGrantUses = pgTable("project_resource_grant_uses", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	grantId: varchar("grant_id", { length: 36 }),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	resourceKind: varchar("resource_kind", { length: 32 }).notNull(),
	resourceId: varchar("resource_id", { length: 36 }).notNull(),
	purpose: varchar({ length: 32 }).notNull(),
	subjectKind: varchar("subject_kind", { length: 32 }).notNull(),
	subjectId: varchar("subject_id", { length: 36 }).notNull(),
	responsibleUserId: varchar("responsible_user_id", { length: 36 }).notNull(),
	boardTaskId: varchar("board_task_id", { length: 36 }),
	outputs: varchar({ length: 32 }).array(),
	requestProposalId: varchar("request_proposal_id", { length: 36 }),
	status: varchar({ length: 16 }).default("active").notNull(),
	endReason: varchar("end_reason", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	endedAt: timestamp("ended_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_resource_grant_uses_grant").on(table.grantId, table.status),
	// One live use per task and resource: a Gmail automation uses one mailbox; a Project topic may bind several offered
	// Sources (one use each), and binds one again after an earlier use of it ended.
	uniqueIndex("uq_project_resource_grant_uses_subject").on(table.subjectKind, table.subjectId, table.resourceId).where(sql`status = 'active'`),
	uniqueIndex("uq_project_resource_grant_uses_request").on(table.requestProposalId).where(sql`request_proposal_id IS NOT NULL`),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "project_resource_grant_uses_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.grantId], foreignColumns: [projectResourceGrants.id], name: "project_resource_grant_uses_grant_id_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_resource_grant_uses_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.responsibleUserId], foreignColumns: [users.id], name: "project_resource_grant_uses_responsible_user_id_fkey" }).onDelete("cascade"),
	check("ck_project_resource_grant_uses_kind", sql`subject_kind IN ('gmail_digest', 'source_goal', 'project_monitoring', 'source_processing_rule')`),
	check("ck_project_resource_grant_uses_status", sql`status IN ('active', 'ended')`),
	check("ck_project_resource_grant_uses_ended", sql`(status = 'ended') = (ended_at IS NOT NULL)`),
	// A use stands on a live grant or on the owner's own approval of exactly this request.
	check("ck_project_resource_grant_uses_basis", sql`grant_id IS NOT NULL OR request_proposal_id IS NOT NULL`),
]);

/**
 * What happened to a grant and its uses, for the owner's and the Project's audit: who granted, changed, revoked,
 * used it (created a task, ran under it, was refused at a run and why), and the requests its owner decided. Codes,
 * ids and times only, never content. Also the run count a `max_runs_per_day` cap is checked against.
 */
export const projectResourceGrantEvents = pgTable("project_resource_grant_events", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	grantId: varchar("grant_id", { length: 36 }),
	useId: varchar("use_id", { length: 36 }),
	actorUserId: varchar("actor_user_id", { length: 36 }),
	event: varchar({ length: 32 }).notNull(),
	code: varchar({ length: 64 }),
	detail: jsonb(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_resource_grant_events_grant").on(table.grantId, table.createdAt),
	index("ix_project_resource_grant_events_project").on(table.spaceId, table.projectId, table.createdAt),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "project_resource_grant_events_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_resource_grant_events_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.grantId], foreignColumns: [projectResourceGrants.id], name: "project_resource_grant_events_grant_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.actorUserId], foreignColumns: [users.id], name: "project_resource_grant_events_actor_user_id_fkey" }).onDelete("set null"),
	check("ck_project_resource_grant_events_event", sql`event IN ('granted', 'updated', 'revoked', 'expired', 'ended', 'task_created', 'task_ended', 'run_admitted', 'run_refused', 'request_created', 'request_approved', 'request_rejected')`),
	check("ck_project_resource_grant_events_code", sql`code IS NULL OR code ~ '^[a-z_]{1,64}$'`),
]);
