import { pgTable, index, uniqueIndex, unique, check, foreignKey, varchar, text, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { spaces } from "./spaces.js";
import { projects } from "./projects.js";
import { users } from "./auth.js";
import { runs } from "./runs.js";
import { artifacts } from "./artifacts.js";
import { inquiryThreadSteps } from "./inquiry.js";
import { workflowExecutions } from "./automations.js";

export const projectOperations = pgTable("project_operations", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	kind: varchar({ length: 32 }).notNull(),
	title: varchar({ length: 256 }).notNull(),
	intentText: text("intent_text"),
	status: varchar({ length: 32 }).notNull(),
	createdByUserId: varchar("created_by_user_id", { length: 36 }),
	initiatingRunId: varchar("initiating_run_id", { length: 36 }),
	planArtifactId: varchar("plan_artifact_id", { length: 36 }),
	progressJson: jsonb("progress_json").default({}).notNull(),
	// Optional problem binding, never a parallel execution container.
	researchCallJson: jsonb("research_call_json"),
	researchStepId: varchar("research_step_id", {length:36}),
	researchCallKey: varchar("research_call_key", {length:256}),
	researchAttempt: integer("research_attempt").default(1).notNull(),
	researchReconcileJson: jsonb("research_reconcile_json").default({}).notNull(),
	version: integer().default(1).notNull(),
	// The operation's current (or most recent) pass. A retry/resume/rescan
	// creates a new WorkflowExecution and repoints this. Do not reopen the
	// previous pass: the engine is a strict per-pass DAG, so a pass is never
	// revisited.
	currentExecutionId: varchar("current_execution_id", { length: 36 }),
	// Incremented each time a new WorkflowExecution pass is started for this
	// operation. Purely observational bookkeeping — correctness against
	// stale/late writes comes from `currentExecutionId` guards and
	// `workflow_execution_node_runs` scoping, not from this counter.
	generation: integer().default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (t): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_research_problem_step").on(t.researchStepId).where(sql`research_step_id IS NOT NULL`),
	uniqueIndex("uq_research_problem_call_key").on(t.spaceId,t.projectId,t.researchCallKey).where(sql`research_call_key IS NOT NULL`),
	foreignKey({columns:[t.researchStepId,t.projectId,t.spaceId],foreignColumns:[inquiryThreadSteps.id,inquiryThreadSteps.projectId,inquiryThreadSteps.spaceId],name:"research_problem_step_scope_fkey"}).onDelete("no action"),
	check("ck_research_problem_call",sql`(research_call_json IS NULL AND research_step_id IS NULL AND research_call_key IS NULL) OR (research_call_json IS NOT NULL AND research_step_id IS NOT NULL AND kind='research' AND research_call_json->>'schema_version'='research_call.v1' AND research_call_json->>'operation_id'=id AND research_call_json->>'step_id'=research_step_id AND research_call_key IS NOT NULL) IS TRUE`),
	check("ck_research_problem_attempt",sql`research_attempt>0`),
	uniqueIndex("uq_project_operations_monitoring_day").on(t.spaceId,t.projectId,sql`(progress_json->>'monitoring_id')`,sql`(progress_json->>'local_date')`).where(sql`kind='custom' AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'run_kind'='daily'`),
	check("ck_project_operations_monitoring_day",sql`NOT (kind='custom' AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'run_kind'='daily') OR (progress_json->>'local_date' IS NOT NULL AND progress_json->>'local_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')`),
	index("ix_project_operations_project_status").on(t.projectId, t.status),
	uniqueIndex("uq_project_operations_active_research_workflow").using(
		"btree",
		t.spaceId.asc().nullsLast(),
		sql`(progress_json->>'workflow_id')`,
	).where(sql`kind = 'research' AND status IN ('active', 'waiting_review') AND progress_json->>'workflow_id' IS NOT NULL`),
	foreignKey({ columns: [t.projectId, t.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_operations_project_fkey" }),
	foreignKey({ columns: [t.spaceId], foreignColumns: [spaces.id], name: "project_operations_space_fkey" }),
	foreignKey({ columns: [t.createdByUserId], foreignColumns: [users.id], name: "project_operations_user_fkey" }),
	foreignKey({ columns: [t.initiatingRunId, t.spaceId], foreignColumns: [runs.id, runs.spaceId], name: "project_operations_run_fkey" }),
	foreignKey({ columns: [t.planArtifactId, t.spaceId], foreignColumns: [artifacts.id, artifacts.spaceId], name: "project_operations_artifact_fkey" }),
	foreignKey({ columns: [t.currentExecutionId, t.spaceId], foreignColumns: [workflowExecutions.id, workflowExecutions.spaceId], name: "project_operations_current_execution_fkey" }),
	unique("uq_project_operations_space_id_id").on(t.id, t.spaceId),
	unique("uq_project_operations_id_project_space").on(t.id, t.projectId, t.spaceId),
	check("ck_project_operations_kind", sql`kind IN ('source_setup','source_backfill','research','custom')`),
	check("ck_project_operations_status", sql`status IN ('draft','active','waiting_review','completed','failed','cancelled')`),
	check("ck_project_operations_version", sql`version >= 1`),
	check("ck_project_operations_generation", sql`generation >= 0`),
]);

export const projectOperationSteps = pgTable("project_operation_steps", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	operationId: varchar("operation_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	seq: integer().notNull(),
	title: varchar({ length: 256 }).notNull(),
	status: varchar({ length: 16 }).notNull(),
	detailJson: jsonb("detail_json").default({}).notNull(),
}, (t): PgTableExtraConfigValue[] => [
	foreignKey({ columns: [t.operationId, t.spaceId], foreignColumns: [projectOperations.id, projectOperations.spaceId], name: "project_operation_steps_operation_fkey" }).onDelete("cascade"),
	unique("uq_project_operation_steps_seq").on(t.operationId, t.seq),
	check("ck_project_operation_steps_status", sql`status IN ('pending','active','blocked','done','skipped')`),
]);

export const projectOperationLinks = pgTable("project_operation_links", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	operationId: varchar("operation_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	targetType: varchar("target_type", { length: 32 }).notNull(),
	targetId: varchar("target_id", { length: 256 }).notNull(),
	role: varchar({ length: 64 }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (t): PgTableExtraConfigValue[] => [
	index("ix_project_operation_links_target").on(t.spaceId, t.targetType, t.targetId),
	foreignKey({ columns: [t.operationId, t.spaceId], foreignColumns: [projectOperations.id, projectOperations.spaceId], name: "project_operation_links_operation_fkey" }).onDelete("cascade"),
	unique("uq_project_operation_links_target").on(t.operationId, t.targetType, t.targetId),
	check("ck_project_operation_links_target_type", sql`target_type IN ('run','job','proposal','artifact','source_backfill_plan','project_source_binding','corpus_sync','research_workflow')`),
]);
