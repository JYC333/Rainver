import { pgTable, index, uniqueIndex, check, foreignKey, varchar, jsonb, text, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import { projects } from "./coreSchemaTables.js";
import { sourceGoals } from "./sourceGoals.js";

/**
 * The person's own organisation of their followed topics (Information Center).
 * Each row is a pointer pair, re-authorized on every read; it never grants
 * access to either topic and carries no collected content. Stored in the
 * owner's Personal Space (receipt storage, like personal memory grants), so a
 * pair may name topics of two Spaces. Revocation keeps the row: the table is
 * its own history. Goals are not `space_objects`, so `object_relations`
 * cannot hold these edges (B12A: narrowly owned, person-scoped lifecycle).
 */
export const informationTopicRelations = pgTable("information_topic_relations", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	kind: varchar({ length: 24 }).notNull(),
	fromSpaceId: varchar("from_space_id", { length: 36 }).notNull(),
	fromGoalId: varchar("from_goal_id", { length: 36 }).notNull(),
	toSpaceId: varchar("to_space_id", { length: 36 }).notNull(),
	toGoalId: varchar("to_goal_id", { length: 36 }).notNull(),
	status: varchar({ length: 16 }).notNull().default("active"),
	reason: text(),
	createdBy: varchar("created_by", { length: 16 }).notNull(),
	createdRunId: varchar("created_run_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
	revokedBy: varchar("revoked_by", { length: 16 }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_information_topic_relations_owner").on(table.ownerUserId, table.createdAt),
	uniqueIndex("uq_information_topic_relations_active").on(table.ownerUserId, table.kind, table.fromGoalId, table.toGoalId).where(sql`status = 'active'`),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_topic_relations_space_id_fkey" }),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "information_topic_relations_owner_user_id_fkey" }),
	foreignKey({ columns: [table.fromSpaceId, table.fromGoalId], foreignColumns: [sourceGoals.spaceId, sourceGoals.id], name: "information_topic_relations_from_goal_fkey" }),
	foreignKey({ columns: [table.toSpaceId, table.toGoalId], foreignColumns: [sourceGoals.spaceId, sourceGoals.id], name: "information_topic_relations_to_goal_fkey" }),
	check("ck_information_topic_relations_kind", sql`kind IN ('related','subtopic','merged_into')`),
	check("ck_information_topic_relations_status", sql`status IN ('active','revoked')`),
	check("ck_information_topic_relations_actor", sql`created_by IN ('person','agent') AND (revoked_by IS NULL OR revoked_by IN ('person','agent'))`),
	check("ck_information_topic_relations_distinct", sql`from_goal_id <> to_goal_id`),
	check("ck_information_topic_relations_revoked", sql`(status = 'revoked') = (revoked_at IS NOT NULL)`),
]);

/**
 * A topic owner's explicit, revocable authorization that a followed topic
 * supplies its collected material to a Project they write, in the same Space.
 * Supply is a live read projection under this row, its conditions and current
 * authority (owner still manages the topic and writes the Project): nothing is
 * copied, and revocation stops it at once. The row is kept as history.
 */
export const informationSupplyGrants = pgTable("information_supply_grants", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	goalId: varchar("goal_id", { length: 36 }).notNull(),
	targetProjectId: varchar("target_project_id", { length: 36 }).notNull(),
	conditionsJson: jsonb("conditions_json").notNull(),
	status: varchar({ length: 16 }).notNull().default("active"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	revokedAt: timestamp("revoked_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_information_supply_grants_project").on(table.spaceId, table.targetProjectId, table.status),
	index("ix_information_supply_grants_goal").on(table.goalId),
	uniqueIndex("uq_information_supply_grants_active").on(table.goalId, table.targetProjectId).where(sql`status = 'active'`),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_supply_grants_space_id_fkey" }),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "information_supply_grants_owner_user_id_fkey" }),
	foreignKey({ columns: [table.spaceId, table.goalId], foreignColumns: [sourceGoals.spaceId, sourceGoals.id], name: "information_supply_grants_goal_fkey" }),
	foreignKey({ columns: [table.targetProjectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "information_supply_grants_project_fkey" }),
	check("ck_information_supply_grants_status", sql`status IN ('active','revoked')`),
	check("ck_information_supply_grants_revoked", sql`(status = 'revoked') = (revoked_at IS NOT NULL)`),
]);
