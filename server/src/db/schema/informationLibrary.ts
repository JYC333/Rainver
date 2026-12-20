import { pgTable, index, unique, check, foreignKey, varchar, integer, text, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";

/**
 * A person's own retained copy of a public original (Information Library).
 *
 * Each row lives in the Space the original was collected in (B4/B5: nothing is
 * copied into another Space) and is readable only by its owner while they are
 * an active member of that Space. It is independent of the follow, Project and
 * Source that collected it: stopping or deleting the follow, archiving or
 * leaving the Project, or archiving the Source leaves it readable. Only public,
 * credential-free, full-retention material that the owner read in full when it
 * was captured is retained (see `informationCenter/library/intake.ts`).
 *
 * `status`: `retained` (readable), `removed` (the owner removed their copy; the
 * row keeps only its identity so a genuinely new collection can retain it again
 * and say so), `blocked` (the owner never wants it retained in this Space).
 */
export const informationLibraryEntries = pgTable("information_library_entries", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	/** Canonical address, else `item:<source item id>`: one entry per original, versions under it. */
	identityKey: text("identity_key").notNull(),
	title: varchar({ length: 1024 }).notNull(),
	canonicalUrl: text("canonical_url"),
	status: varchar({ length: 16 }).notNull().default("retained"),
	/** First reason it entered: `follow` (automatic, personal Space), `favorite` or `kept` (the owner's explicit act). */
	retentionBasis: varchar("retention_basis", { length: 16 }).notNull(),
	currentVersionId: varchar("current_version_id", { length: 36 }),
	publishedAt: timestamp("published_at", { withTimezone: true, mode: "string" }),
	firstRetainedAt: timestamp("first_retained_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	lastCollectedAt: timestamp("last_collected_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	removedAt: timestamp("removed_at", { withTimezone: true, mode: "string" }),
	blockedAt: timestamp("blocked_at", { withTimezone: true, mode: "string" }),
	/** Set when a later genuine collection retained it again after the owner removed it (a quiet hint, never a notice). */
	recollectedAt: timestamp("recollected_at", { withTimezone: true, mode: "string" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_information_library_entries_identity").on(table.ownerUserId, table.spaceId, table.identityKey),
	unique("uq_information_library_entries_id_space").on(table.id, table.spaceId),
	index("ix_information_library_entries_space").on(table.spaceId),
	index("ix_information_library_entries_owner").on(table.ownerUserId, table.status, table.lastCollectedAt),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_library_entries_space_id_fkey" }),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "information_library_entries_owner_user_id_fkey" }),
	check("ck_information_library_entries_status", sql`status IN ('retained','removed','blocked')`),
	check("ck_information_library_entries_basis", sql`retention_basis IN ('follow','favorite','kept')`),
	check("ck_information_library_entries_blocked", sql`(status = 'blocked') = (blocked_at IS NOT NULL)`),
	check("ck_information_library_entries_retained_version", sql`status = 'retained' OR current_version_id IS NULL`),
]);

/**
 * One stored body per owner, Space and normalized-body hash (`source_reading_body_hash`: NFC, collapsed
 * whitespace), shared by every entry and version with that text: identical text is kept once, formatting-only
 * changes add nothing. `body_text` is a PostgreSQL TOAST-compressed text column.
 */
export const informationLibraryBodies = pgTable("information_library_bodies", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	bodyHash: varchar("body_hash", { length: 64 }).notNull(),
	bodyText: text("body_text").notNull(),
	byteSize: integer("byte_size").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_information_library_bodies_hash").on(table.ownerUserId, table.spaceId, table.bodyHash),
	unique("uq_information_library_bodies_id_space").on(table.id, table.spaceId),
	index("ix_information_library_bodies_space").on(table.spaceId),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "information_library_bodies_space_id_fkey" }),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "information_library_bodies_owner_user_id_fkey" }),
	check("ck_information_library_bodies_size", sql`byte_size >= 0`),
]);

/**
 * A substantive version of an entry: one per distinct normalized body. `captured_at` / `last_captured_at` are the real
 * capture times of the first and latest extraction with that text; the current version is the latest captured.
 */
export const informationLibraryVersions = pgTable("information_library_versions", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	entryId: varchar("entry_id", { length: 36 }).notNull(),
	bodyId: varchar("body_id", { length: 36 }).notNull(),
	bodyHash: varchar("body_hash", { length: 64 }).notNull(),
	sourceItemId: varchar("source_item_id", { length: 36 }),
	capturedAt: timestamp("captured_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	lastCapturedAt: timestamp("last_captured_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_information_library_versions_body").on(table.entryId, table.bodyHash),
	index("ix_information_library_versions_entry").on(table.entryId, table.capturedAt),
	index("ix_information_library_versions_body").on(table.bodyId, table.spaceId),
	foreignKey({ columns: [table.entryId, table.spaceId], foreignColumns: [informationLibraryEntries.id, informationLibraryEntries.spaceId], name: "information_library_versions_entry_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.bodyId, table.spaceId], foreignColumns: [informationLibraryBodies.id, informationLibraryBodies.spaceId], name: "information_library_versions_body_fkey" }),
]);

/**
 * Every authorized place the entry was collected from: the Source item, the follow (topic) or explicit act, the
 * Project and the Source's name at the time. Pointers and labels only; reading them back re-checks nothing but
 * the entry's owner gate, and a Project name is shown only while the owner still reads that Project.
 */
export const informationLibraryOrigins = pgTable("information_library_origins", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	entryId: varchar("entry_id", { length: 36 }).notNull(),
	sourceItemId: varchar("source_item_id", { length: 36 }).notNull(),
	/** The goal id, or `favorite` / `kept`. */
	originKey: varchar("origin_key", { length: 36 }).notNull(),
	basis: varchar({ length: 16 }).notNull(),
	goalId: varchar("goal_id", { length: 36 }),
	projectId: varchar("project_id", { length: 36 }),
	sourceConnectionId: varchar("source_connection_id", { length: 36 }),
	sourceName: varchar("source_name", { length: 512 }),
	sourceUrl: text("source_url"),
	firstCollectedAt: timestamp("first_collected_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	lastCollectedAt: timestamp("last_collected_at", { withTimezone: true, mode: "string" }).notNull().defaultNow(),
	/** Real capture time of the latest extraction retained from this origin (backfill skips what it already holds). */
	lastCapturedAt: timestamp("last_captured_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_information_library_origins_origin").on(table.entryId, table.sourceItemId, table.originKey),
	index("ix_information_library_origins_item").on(table.spaceId, table.sourceItemId),
	foreignKey({ columns: [table.entryId, table.spaceId], foreignColumns: [informationLibraryEntries.id, informationLibraryEntries.spaceId], name: "information_library_origins_entry_fkey" }).onDelete("cascade"),
	check("ck_information_library_origins_basis", sql`basis IN ('follow','favorite','kept')`),
]);
