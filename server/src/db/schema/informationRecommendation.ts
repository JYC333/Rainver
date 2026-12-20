import { pgTable, primaryKey, index, check, foreignKey, varchar, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

/**
 * One person's own Information Center recommendation preferences.
 *
 * Owner-only, person-scoped state stored in the owner's Personal Space (receipt storage, like topic relations), never
 * general memory and never read for another person. Rows hold pointers only: a result is named by the SHA-256 of its
 * key (never its address or title), topics and Sources by id; every read re-checks what the person reads now. These
 * tables only reorder the person's Recommended list; collection, storage, search, All results and reminders never read
 * them. Reset deletes the feedback, settings and shown records and moves `reset_at`, before which reading is ignored.
 */
export const informationRecommendationProfiles = pgTable("information_recommendation_profiles", {
	userId: varchar("user_id", { length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	resetAt: timestamp("reset_at", { withTimezone: true, mode: "string" }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_recommendation_profiles_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_recommendation_profiles_space_fkey" }),
]);

/** The person's explicit setting for one topic or Source; no row means "learned from feedback". */
export const informationRecommendationSettings = pgTable("information_recommendation_settings", {
	userId: varchar("user_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	target: varchar({ length: 16 }).notNull(),
	/** The topic's or Source's own Space (a pointer; never grants access). */
	targetSpaceId: varchar("target_space_id", { length: 36 }).notNull(),
	targetId: varchar("target_id", { length: 36 }).notNull(),
	setting: varchar({ length: 16 }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.userId, table.target, table.targetId], name: "information_recommendation_settings_pkey" }),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_recommendation_settings_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_recommendation_settings_space_fkey" }),
	check("ck_information_recommendation_settings_target", sql`target IN ('topic','source')`),
	check("ck_information_recommendation_settings_setting", sql`setting IN ('more','less','neutral')`),
]);

/**
 * Explicit feedback on one result, and the topics and Sources it came from when given (pointer snapshot, re-checked
 * on every read so a topic the person lost is never applied or named).
 */
export const informationRecommendationFeedback = pgTable("information_recommendation_feedback", {
	userId: varchar("user_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	keyHash: varchar("key_hash", { length: 64 }).notNull(),
	signal: varchar({ length: 24 }).notNull(),
	/** `[{space_id, goal_id, source_connection_id}]` of the readable copies when the feedback was given. */
	originsJson: jsonb("origins_json").default([]).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.userId, table.keyHash], name: "information_recommendation_feedback_pkey" }),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_recommendation_feedback_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_recommendation_feedback_space_fkey" }),
	check("ck_information_recommendation_feedback_signal", sql`signal IN ('not_interested','more_like_this')`),
	check("ck_information_recommendation_feedback_origins", sql`jsonb_typeof(origins_json) = 'array'`),
]);

/**
 * Evidence that the Recommended page really showed a result: counted once per UTC day. Ignoring is inferred only from
 * these rows (shown on several days, never opened, starred or marked), never from a result merely being listed.
 */
export const informationRecommendationShown = pgTable("information_recommendation_shown", {
	userId: varchar("user_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	keyHash: varchar("key_hash", { length: 64 }).notNull(),
	originsJson: jsonb("origins_json").default([]).notNull(),
	/** `[{space_id, source_item_id}]` of the copies shown, to tell whether any was opened since. */
	itemsJson: jsonb("items_json").default([]).notNull(),
	shownDays: integer("shown_days").default(1).notNull(),
	firstShownAt: timestamp("first_shown_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	lastShownAt: timestamp("last_shown_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.userId, table.keyHash], name: "information_recommendation_shown_pkey" }),
	index("ix_information_recommendation_shown_days").on(table.userId, table.shownDays),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "information_recommendation_shown_user_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_recommendation_shown_space_fkey" }),
	check("ck_information_recommendation_shown_days", sql`shown_days >= 1`),
	check("ck_information_recommendation_shown_json", sql`jsonb_typeof(origins_json) = 'array' AND jsonb_typeof(items_json) = 'array'`),
]);
