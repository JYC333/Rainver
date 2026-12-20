import { pgTable, index, uniqueIndex, check, foreignKey, varchar, boolean, text, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

/**
 * One person's own Information Center alerts (`informationCenter/alerts/`).
 *
 * Owner-only, person-scoped state stored in the owner's Personal Space (receipt storage, like recommendation
 * preferences), never general memory and never read for another person. Rules and deliveries hold pointers only (a
 * topic, Source or collected item by id, a result by the SHA-256 of its key); every read and every send re-checks
 * what the person reads now. Recommendation preferences never read or change these tables, and these never change
 * collection, storage or search.
 */

/** An explicit alert condition. Cancelling keeps the row as `cancelled` (never listed or matched again). */
export const informationAlertRules = pgTable("information_alert_rules", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	kind: varchar({ length: 24 }).notNull(),
	status: varchar({ length: 16 }).default("active").notNull(),
	urgent: boolean().default(false).notNull(),
	/** The topic's or Source's own Space (a pointer; never grants access). */
	targetSpaceId: varchar("target_space_id", { length: 36 }),
	goalId: varchar("goal_id", { length: 36 }),
	sourceConnectionId: varchar("source_connection_id", { length: 36 }),
	keyword: varchar({ length: 100 }),
	createdBy: varchar("created_by", { length: 16 }).default("person").notNull(),
	runId: varchar("run_id", { length: 36 }),
	/** When the person's Assistant last changed this rule (its daily budget counts these). */
	agentChangedAt: timestamp("agent_changed_at", { withTimezone: true, mode: "string" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_information_alert_rules_user").on(table.userId, table.status),
	index("ix_information_alert_rules_goal").on(table.goalId),
	index("ix_information_alert_rules_source").on(table.sourceConnectionId),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_alert_rules_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_alert_rules_space_fkey" }),
	check("ck_information_alert_rules_kind", sql`kind IN ('topic','source','keyword','important_change')`),
	check("ck_information_alert_rules_status", sql`status IN ('active','paused','cancelled')`),
	check("ck_information_alert_rules_created_by", sql`created_by IN ('person','agent')`),
	check("ck_information_alert_rules_target", sql`(kind='topic' AND goal_id IS NOT NULL AND source_connection_id IS NULL AND keyword IS NULL)
		OR (kind='source' AND source_connection_id IS NOT NULL AND goal_id IS NULL AND keyword IS NULL)
		OR (kind='keyword' AND keyword IS NOT NULL AND source_connection_id IS NULL)
		OR (kind='important_change' AND keyword IS NULL AND source_connection_id IS NULL)`),
	check("ck_information_alert_rules_space", sql`(goal_id IS NULL AND source_connection_id IS NULL) OR target_space_id IS NOT NULL`),
]);

/** The person's alert settings; no row means the defaults (proactive on, no quiet hours, in-app only). */
export const informationAlertSettings = pgTable("information_alert_settings", {
	userId: varchar("user_id", { length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	proactive: boolean().default(true).notNull(),
	quietEnabled: boolean("quiet_enabled").default(false).notNull(),
	quietStart: varchar("quiet_start", { length: 5 }).default("22:00").notNull(),
	quietEnd: varchar("quiet_end", { length: 5 }).default("07:00").notNull(),
	timeZone: varchar("time_zone", { length: 64 }).default("UTC").notNull(),
	urgentDuringQuiet: boolean("urgent_during_quiet").default(true).notNull(),
	wechat: boolean().default(false).notNull(),
	agentChangedAt: timestamp("agent_changed_at", { withTimezone: true, mode: "string" }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_alert_settings_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_alert_settings_space_fkey" }),
	check("ck_information_alert_settings_quiet", sql`quiet_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND quiet_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'`),
]);

/**
 * One alert for one person: queued in the collection's own transaction, sent by the `information_alert_dispatch`
 * Job after every gate is checked again, held during quiet hours, or withdrawn. `dedupe_key` makes a result alert a
 * person once (and each important change once), however many topics, Sources, rules or collections find it.
 */
export const informationAlertDeliveries = pgTable("information_alert_deliveries", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	dedupeKey: varchar("dedupe_key", { length: 160 }).notNull(),
	basis: varchar({ length: 16 }).notNull(),
	ruleId: varchar("rule_id", { length: 36 }),
	reason: varchar({ length: 24 }).notNull(),
	priority: varchar({ length: 8 }).notNull(),
	/** The collected copy that raised it, in its own Space (pointers; never grant access). */
	itemSpaceId: varchar("item_space_id", { length: 36 }).notNull(),
	sourceItemId: varchar("source_item_id", { length: 36 }).notNull(),
	goalId: varchar("goal_id", { length: 36 }).notNull(),
	sourceConnectionId: varchar("source_connection_id", { length: 36 }).notNull(),
	goalRunId: varchar("goal_run_id", { length: 36 }),
	resultKeyHash: varchar("result_key_hash", { length: 64 }).notNull(),
	/** The collecting Agent marked this item urgent (kept only for a full-access reader; every later check re-reads access). */
	agentUrgent: boolean("agent_urgent").default(false).notNull(),
	status: varchar({ length: 16 }).default("queued").notNull(),
	withdrawnReason: varchar("withdrawn_reason", { length: 40 }),
	wechatStatus: varchar("wechat_status", { length: 16 }),
	note: text(),
	dueAt: timestamp("due_at", { withTimezone: true, mode: "string" }),
	sentAt: timestamp("sent_at", { withTimezone: true, mode: "string" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("ux_information_alert_deliveries_dedupe").on(table.userId, table.dedupeKey),
	index("ix_information_alert_deliveries_user").on(table.userId, table.createdAt),
	index("ix_information_alert_deliveries_rule").on(table.ruleId),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_alert_deliveries_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_alert_deliveries_space_fkey" }),
	check("ck_information_alert_deliveries_basis", sql`basis IN ('rule','proactive')`),
	check("ck_information_alert_deliveries_priority", sql`priority IN ('high','normal')`),
	check("ck_information_alert_deliveries_status", sql`status IN ('queued','held','sent','withdrawn')`),
	check("ck_information_alert_deliveries_reason", sql`reason IN ('topic','source','keyword','important_change','agent_urgent','deadline','changed_important')`),
]);
