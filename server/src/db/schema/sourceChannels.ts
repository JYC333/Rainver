import { pgTable, index, unique, uniqueIndex, check, foreignKey, varchar, text, boolean, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import { sourceConnections, sourceItems } from "./coreSchemaTables.js";
import { researchQueryAttempts } from "./research.js";

export const sourceChannels = pgTable("source_channels", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	sourceConnectionId: varchar("source_connection_id", { length: 36 }).notNull(),
	createdByUserId: varchar("created_by_user_id", { length: 36 }).notNull(),
	name: varchar({ length: 512 }).notNull(),
	channelType: varchar("channel_type", { length: 32 }).notNull(),
	endpointUrl: text("endpoint_url"),
	queryJson: jsonb("query_json"),
	providerQueryJson: jsonb("provider_query_json"),
	queryFingerprint: varchar("query_fingerprint", { length: 128 }),
	status: varchar({ length: 32 }).notNull(),
	fetchFrequency: varchar("fetch_frequency", { length: 32 }).notNull(),
	scheduleRuleJson: jsonb("schedule_rule_json"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
	/**
	 * Advanced by the `source_channels_access_revision` trigger (migration 0047) on any change of its Space, its
	 * connection or whether it is archived, by every writer: archiving a channel and bringing it back (`source.channel.update`) gives it a revision
	 * no earlier state had, though its id, the reader's subscription and window stay the same. Evidence text a
	 * subscription or window on it admitted is continued only while the channel is still at the revision it was
	 * released under (`connectionReaderBasisSql`).
	 */
	accessRevision: integer("access_revision").default(0).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_source_channels_space_status").using("btree", table.spaceId.asc().nullsLast(), table.status.asc().nullsLast()),
	index("ix_source_channels_connection_status").using("btree", table.sourceConnectionId.asc().nullsLast(), table.status.asc().nullsLast()),
	index("ix_source_channels_fingerprint").using("btree", table.spaceId.asc().nullsLast(), table.queryFingerprint.asc().nullsLast()),
	unique("uq_source_channels_id_space").on(table.id, table.spaceId),
	uniqueIndex("uq_source_channels_active_fingerprint").using("btree", table.spaceId.asc().nullsLast(), table.sourceConnectionId.asc().nullsLast(), table.queryFingerprint.asc().nullsLast()).where(sql`status <> 'archived'`),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "source_channels_space_id_fkey" }),
	foreignKey({ columns: [table.sourceConnectionId, table.spaceId], foreignColumns: [sourceConnections.id, sourceConnections.spaceId], name: "source_channels_connection_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.createdByUserId], foreignColumns: [users.id], name: "source_channels_created_by_user_id_fkey" }),
	check("ck_source_channels_type", sql`channel_type IN ('search','feed','web_page','custom_source')`),
	check("ck_source_channels_status", sql`status IN ('active','paused','archived')`),
	check("ck_source_channels_fetch_frequency", sql`fetch_frequency IN ('manual','hourly','daily','weekly')`),
	check("ck_source_channels_query_object", sql`jsonb_typeof(query_json) = 'object'::text`),
	check("ck_source_channels_provider_query_object", sql`jsonb_typeof(provider_query_json) = 'object'::text`),
]);

/** Executable, versioned configuration for search-type source channels. */
export const sourceSearchSpecs = pgTable("source_search_specs", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	sourceChannelId: varchar("source_channel_id", { length: 36 }).notNull(),
	providerKey: varchar("provider_key", { length: 32 }).notNull(),
	researchQueryAttemptId: varchar("research_query_attempt_id", { length: 36 }),
	compiledProviderQueryJson: jsonb("compiled_provider_query_json").notNull(),
	queryFingerprint: varchar("query_fingerprint", { length: 128 }).notNull(),
	activeVersion: integer("active_version").default(1).notNull(),
	activatedAt: timestamp("activated_at", { withTimezone: true, mode: "string" }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_source_search_specs_channel").on(table.sourceChannelId),
	uniqueIndex("uq_source_search_specs_attempt").on(table.researchQueryAttemptId).where(sql`research_query_attempt_id IS NOT NULL`),
	foreignKey({ columns: [table.sourceChannelId, table.spaceId], foreignColumns: [sourceChannels.id, sourceChannels.spaceId], name: "source_search_specs_channel_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.researchQueryAttemptId], foreignColumns: [researchQueryAttempts.id], name: "source_search_specs_attempt_delete_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.researchQueryAttemptId, table.spaceId], foreignColumns: [researchQueryAttempts.id, researchQueryAttempts.spaceId], name: "source_search_specs_attempt_fkey" }),
	check("ck_source_search_specs_provider", sql`provider_key IN ('arxiv','openalex','semantic_scholar','web_search')`),
	check("ck_source_search_specs_version", sql`active_version >= 1`),
	check("ck_source_search_specs_compiled_query", sql`jsonb_typeof(compiled_provider_query_json) = 'object'::text`),
]);

export const sourceChannelItemLinks = pgTable("source_channel_item_links", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	sourceChannelId: varchar("source_channel_id", { length: 36 }).notNull(),
	sourceItemId: varchar("source_item_id", { length: 36 }).notNull(),
	status: varchar({ length: 32 }).default("active").notNull(),
	matchedAt: timestamp("matched_at", { withTimezone: true, mode: "string" }).notNull(),
	matchReason: text("match_reason"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_source_channel_item_links_channel").using("btree", table.sourceChannelId.asc().nullsLast()),
	index("ix_source_channel_item_links_item").using("btree", table.sourceItemId.asc().nullsLast()),
	index("ix_source_channel_item_links_status").using("btree", table.spaceId.asc().nullsLast(), table.status.asc().nullsLast()),
	unique("uq_source_channel_item_links_channel_item").on(table.sourceChannelId, table.sourceItemId),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "source_channel_item_links_space_id_fkey" }),
	foreignKey({ columns: [table.sourceChannelId, table.spaceId], foreignColumns: [sourceChannels.id, sourceChannels.spaceId], name: "source_channel_item_links_channel_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.sourceItemId], foreignColumns: [sourceItems.id], name: "source_channel_item_links_item_id_fkey" }).onDelete("cascade"),
	check("ck_source_channel_item_links_status", sql`status IN ('active','archived')`),
]);

export const sourceChannelUserSubscriptions = pgTable("source_channel_user_subscriptions", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	sourceChannelId: varchar("source_channel_id", { length: 36 }).notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	status: varchar({ length: 32 }).notNull(),
	libraryEnabled: boolean("library_enabled").default(true).notNull(),
	digestEnabled: boolean("digest_enabled").default(true).notNull(),
	recommendedByUserId: varchar("recommended_by_user_id", { length: 36 }),
	recommendationMessage: text("recommendation_message"),
	lastNotifiedAt: timestamp("last_notified_at", { withTimezone: true, mode: "string" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
	/**
	 * Advanced by the `source_channel_user_subscriptions_access_revision` trigger (migration 0046) on any change of
	 * its Space, channel, reader or status, by every writer: unsubscribing and subscribing again gives the row a
	 * revision no earlier state had, within one millisecond too (`updated_at` is the writer's clock). Evidence text
	 * a live subscription alone admitted is continued only while the subscription is still at the revision it was
	 * released under (`connectionReaderBasisSql`).
	 */
	accessRevision: integer("access_revision").default(0).notNull(),
	/**
	 * Advanced by the `source_channel_user_subscriptions_library_revision` trigger (migration 0048) on any change of
	 * its Space, channel, reader or whether its items are listed in the reader's Library (`library_enabled`), by every
	 * writer — not by subscribing or unsubscribing. A Source item the Library delivered is continued only while each
	 * subscription its Library admission read (the window covering it, else the live Library subscription) is still at
	 * the Library revision it was released under (`connectionReaderBasisSql`, Library mode): turning the Library off and
	 * on again stops it; an ordinary unsubscribe that closes its window does not.
	 */
	libraryRevision: integer("library_revision").default(0).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_source_channel_user_subscriptions_channel_status").using("btree", table.spaceId.asc().nullsLast(), table.sourceChannelId.asc().nullsLast(), table.status.asc().nullsLast()),
	index("ix_source_channel_user_subscriptions_user_status").using("btree", table.spaceId.asc().nullsLast(), table.userId.asc().nullsLast(), table.status.asc().nullsLast()),
	uniqueIndex("uq_source_channel_user_subscriptions_space_channel_user").using("btree", table.spaceId.asc().nullsLast(), table.sourceChannelId.asc().nullsLast(), table.userId.asc().nullsLast()),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "source_channel_user_subscriptions_space_id_fkey" }),
	foreignKey({ columns: [table.sourceChannelId, table.spaceId], foreignColumns: [sourceChannels.id, sourceChannels.spaceId], name: "source_channel_user_subscriptions_channel_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "source_channel_user_subscriptions_user_id_fkey" }),
	foreignKey({ columns: [table.recommendedByUserId], foreignColumns: [users.id], name: "source_channel_user_subscriptions_recommended_by_user_id_fkey" }).onDelete("set null"),
	check("ck_source_channel_user_subscriptions_status", sql`status IN ('subscribed','pending','dismissed','muted')`),
]);

/**
 * One row per period in which a person received a channel's items: opened
 * when their subscription becomes `subscribed`, closed when it leaves it.
 * Items first seen inside a closed window stay readable after unsubscribing
 * (historical reading eligibility) for as long as the connection still
 * admits the reader; every rejoin opens a new window, so earlier periods are
 * never overwritten.
 */
export const sourceChannelSubscriptionWindows = pgTable("source_channel_subscription_windows", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	sourceChannelId: varchar("source_channel_id", { length: 36 }).notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	subscribedAt: timestamp("subscribed_at", { withTimezone: true, mode: "string" }).notNull(),
	unsubscribedAt: timestamp("unsubscribed_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_source_channel_subscription_windows_reader").using("btree", table.spaceId.asc().nullsLast(), table.userId.asc().nullsLast(), table.sourceChannelId.asc().nullsLast()),
	uniqueIndex("uq_source_channel_subscription_windows_open").using("btree", table.spaceId.asc().nullsLast(), table.sourceChannelId.asc().nullsLast(), table.userId.asc().nullsLast()).where(sql`unsubscribed_at IS NULL`),
	foreignKey({ columns: [table.sourceChannelId, table.spaceId], foreignColumns: [sourceChannels.id, sourceChannels.spaceId], name: "source_channel_subscription_windows_channel_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "source_channel_subscription_windows_user_id_fkey" }),
	check("ck_source_channel_subscription_windows_order", sql`unsubscribed_at IS NULL OR unsubscribed_at >= subscribed_at`),
]);
