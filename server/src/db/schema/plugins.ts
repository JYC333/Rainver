import { pgTable, index, uniqueIndex, unique, check, foreignKey, varchar, text, boolean, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { spaces } from "./spaces.js";
import { projects } from "./coreSchemaTables.js";

export const codePatchSnapshots = pgTable("code_patch_snapshots", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	proposalId: varchar("proposal_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectFolderId: varchar("project_folder_id", { length: 36 }).notNull(),
	filesJson: jsonb("files_json").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	status: varchar({ length: 32 }).default('available').notNull(),
	rolledBackByUserId: varchar("rolled_back_by_user_id", { length: 36 }),
	rolledBackAt: timestamp("rolled_back_at", { withTimezone: true, mode: 'string' }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_code_patch_snapshots_expires_at").using("btree", table.expiresAt.asc().nullsLast()),
	index("ix_code_patch_snapshots_proposal_id").using("btree", table.proposalId.asc().nullsLast()),
	index("ix_code_patch_snapshots_project_folder_id").using("btree", table.projectFolderId.asc().nullsLast()),
	check("ck_code_patch_snapshots_status", sql`(status)::text = ANY (ARRAY[('available'::character varying)::text, ('rolled_back'::character varying)::text, ('pruned'::character varying)::text])`),
]);

/** Durable undo records for direct, user-authored Files & Code edits. */
export const projectFileRevisions = pgTable("project_file_revisions", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	projectFolderId: varchar("project_folder_id", { length: 36 }).notNull(),
	workspaceLocationId: varchar("workspace_location_id", { length: 36 }).notNull(),
	path: varchar({ length: 2048 }).notNull(),
	beforeExists: boolean("before_exists").notNull(),
	beforeContent: text("before_content"),
	afterExists: boolean("after_exists").notNull(),
	afterSha256: varchar("after_sha256", { length: 64 }),
	createdByUserId: varchar("created_by_user_id", { length: 36 }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	status: varchar({ length: 32 }).default('available').notNull(),
	rolledBackByUserId: varchar("rolled_back_by_user_id", { length: 36 }),
	rolledBackAt: timestamp("rolled_back_at", { withTimezone: true, mode: 'string' }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_file_revisions_folder_path").using("btree", table.projectFolderId.asc().nullsLast(), table.path.asc().nullsLast()),
	index("ix_project_file_revisions_expires_at").using("btree", table.expiresAt.asc().nullsLast()),
	check("ck_project_file_revisions_status", sql`(status)::text = ANY (ARRAY[('available'::character varying)::text, ('rolled_back'::character varying)::text, ('pruned'::character varying)::text])`),
	check("ck_project_file_revisions_before_content", sql`before_exists OR before_content IS NULL`),
	check("ck_project_file_revisions_after_hash", sql`after_exists OR after_sha256 IS NULL`),
]);

export const officialPluginEnablements = pgTable("official_plugin_enablements", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }),
	userId: varchar("user_id", { length: 36 }),
	pluginId: varchar("plugin_id", { length: 128 }).notNull(),
	enabled: boolean().notNull(),
	visible: boolean().default(true).notNull(),
	settingsJson: jsonb("settings_json").default({}).notNull(),
	enabledAt: timestamp("enabled_at", { withTimezone: true, mode: 'string' }),
	enabledByUserId: varchar("enabled_by_user_id", { length: 36 }),
	disabledAt: timestamp("disabled_at", { withTimezone: true, mode: 'string' }),
	disabledByUserId: varchar("disabled_by_user_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
	/**
	 * Advanced by the `official_plugin_enablements_access_revision` trigger (migration 0048) on any change of its
	 * scope, plugin or `enabled`, by every writer: the formal enable/disable (`upsertEnablement`) keeps the row's id and
	 * stamps `updated_at` with the writer's millisecond clock, so a disable and re-enable within one millisecond looked
	 * unchanged. A plugin's Agent role is continued only while each enablement its offer read is at the revision it was
	 * released under (`pluginRoleRootGrants`).
	 */
	accessRevision: integer("access_revision").default(0).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("official_plugin_enablements_plugin_space_idx").using("btree", table.pluginId.asc().nullsLast(), table.spaceId.asc().nullsLast()).where(sql`(space_id IS NOT NULL)`),
	index("official_plugin_enablements_space_idx").using("btree", table.spaceId.asc().nullsLast()).where(sql`(space_id IS NOT NULL)`),
	uniqueIndex("official_plugin_enablements_space_unique").using("btree", table.pluginId.asc().nullsLast(), table.spaceId.asc().nullsLast()).where(sql`((space_id IS NOT NULL) AND (user_id IS NULL))`),
	uniqueIndex("official_plugin_enablements_user_unique").using("btree", table.pluginId.asc().nullsLast(), table.userId.asc().nullsLast()).where(sql`((space_id IS NULL) AND (user_id IS NOT NULL))`),
	check("official_plugin_enablements_settings_is_object", sql`jsonb_typeof(settings_json) = 'object'::text`),
	check("official_plugin_enablements_plugin_id_non_empty", sql`(plugin_id)::text <> ''::text`),
	check("official_plugin_enablements_scope_check", sql`((space_id IS NOT NULL) AND (user_id IS NULL)) OR ((space_id IS NULL) AND (user_id IS NOT NULL))`),
]);

export const officialPluginEvents = pgTable("official_plugin_events", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }),
	pluginId: varchar("plugin_id", { length: 128 }).notNull(),
	eventType: varchar("event_type", { length: 64 }).notNull(),
	actorUserId: varchar("actor_user_id", { length: 36 }),
	targetUserId: varchar("target_user_id", { length: 36 }),
	metadataJson: jsonb("metadata_json").default({}).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("official_plugin_events_plugin_space_idx").using("btree", table.pluginId.asc().nullsLast(), table.spaceId.asc().nullsLast(), table.createdAt.desc().nullsFirst()).where(sql`(space_id IS NOT NULL)`),
	index("official_plugin_events_space_idx").using("btree", table.spaceId.asc().nullsLast(), table.createdAt.desc().nullsFirst()).where(sql`(space_id IS NOT NULL)`),
	check("official_plugin_events_event_type_non_empty", sql`(event_type)::text <> ''::text`),
	check("official_plugin_events_metadata_is_object", sql`jsonb_typeof(metadata_json) = 'object'::text`),
	check("official_plugin_events_plugin_id_non_empty", sql`(plugin_id)::text <> ''::text`),
]);

/**
 * One process's hold on an operation package's local effects for one scope
 * generation (`plugins/lifecycle.ts`). Local resources are bound to the hold
 * they were admitted under, so a cleanup only ever closes its own hold: a newer
 * enable admits work under a new hold. `owner_instance` is the process whose
 * session advisory lock is its lease; only that process can release the hold,
 * and only a verifiably ended lease (`owner_gone`) settles it elsewhere.
 * `releasing` is the durable obligation a disable round recorded.
 */
export const officialPluginScopeHolds = pgTable("official_plugin_scope_holds", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	pluginId: varchar("plugin_id", { length: 128 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	ownerInstance: varchar("owner_instance", { length: 36 }).notNull(),
	state: varchar({ length: 16 }).notNull(),
	/** The plugin whose disable round requested the release (its card shows the obligation). */
	releasePluginId: varchar("release_plugin_id", { length: 128 }),
	releaseRound: varchar("release_round", { length: 36 }),
	attempts: integer().default(0).notNull(),
	needsAttention: boolean("needs_attention").default(false).notNull(),
	lastOutcome: varchar("last_outcome", { length: 24 }),
	lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: 'string' }),
	nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: 'string' }),
	ownerLostAt: timestamp("owner_lost_at", { withTimezone: true, mode: 'string' }),
	releasedAt: timestamp("released_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("official_plugin_scope_holds_active_owner").using("btree", table.pluginId.asc().nullsLast(), table.spaceId.asc().nullsLast(), table.userId.asc().nullsLast(), table.ownerInstance.asc().nullsLast()).where(sql`((state)::text = 'active'::text)`),
	index("official_plugin_scope_holds_releasing_owner_idx").using("btree", table.ownerInstance.asc().nullsLast()).where(sql`((state)::text = 'releasing'::text)`),
	index("official_plugin_scope_holds_round_idx").using("btree", table.releaseRound.asc().nullsLast()).where(sql`((state)::text = 'releasing'::text)`),
	index("official_plugin_scope_holds_scope_idx").using("btree", table.pluginId.asc().nullsLast(), table.spaceId.asc().nullsLast(), table.userId.asc().nullsLast()),
	check("official_plugin_scope_holds_state", sql`(state)::text = ANY (ARRAY['active'::text, 'releasing'::text, 'released'::text, 'owner_gone'::text])`),
	check("official_plugin_scope_holds_round", sql`((state)::text <> 'releasing'::text) OR ((release_round IS NOT NULL) AND (release_plugin_id IS NOT NULL) AND (next_attempt_at IS NOT NULL))`),
	check("official_plugin_scope_holds_attempts", sql`attempts >= 0`),
]);

export const pluginInstalls = pgTable("plugin_installs", {
 lifecycleState: varchar("lifecycle_state", {length:32}).default("installed").notNull(),
 lifecycleError: text("lifecycle_error"),
	id: varchar({ length: 36 }).default(sql`gen_random_uuid()`).primaryKey().notNull(),
	pluginId: varchar("plugin_id", { length: 64 }).notNull(),
	installedVersion: varchar("installed_version", { length: 32 }).notNull(),
	status: varchar({ length: 16 }).default('active').notNull(),
	source: varchar({ length: 16 }).default('official').notNull(),
	installedAt: timestamp("installed_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	installedByUserId: varchar("installed_by_user_id", { length: 36 }),
	packageHash: text("package_hash"),
	manifestJson: jsonb("manifest_json").default({}).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("plugin_installs_status_idx").using("btree", table.status.asc().nullsLast()),
	unique("plugin_installs_plugin_id_unique").on(table.pluginId),
	check("plugin_installs_plugin_id_nonempty", sql`length(TRIM(BOTH FROM (plugin_id)::text)) > 0`),
	check("plugin_installs_source_valid", sql`(source)::text = ANY ((ARRAY['built_in'::character varying, 'official'::character varying, 'local'::character varying])::text[])`),
	check("plugin_installs_status_valid", sql`(status)::text = ANY ((ARRAY['active'::character varying, 'disabled'::character varying, 'removed'::character varying])::text[])`),
]);

export const pluginMigrations = pgTable("plugin_migrations", {
	id: varchar({ length: 36 }).default(sql`gen_random_uuid()`).primaryKey().notNull(),
	pluginId: varchar("plugin_id", { length: 64 }).notNull(),
	pluginVersion: varchar("plugin_version", { length: 32 }).notNull(),
	migrationId: varchar("migration_id", { length: 128 }).notNull(),
	checksum: text(),
	appliedAt: timestamp("applied_at", { withTimezone: true, mode: 'string' }).defaultNow().notNull(),
	status: varchar({ length: 16 }).default('applied').notNull(),
	errorMessage: text("error_message"),
}, (table): PgTableExtraConfigValue[] => [
	index("plugin_migrations_plugin_id_idx").using("btree", table.pluginId.asc().nullsLast()),
	unique("plugin_migrations_unique").on(table.migrationId, table.pluginId),
	check("plugin_migrations_status_valid", sql`(status)::text = ANY ((ARRAY['applied'::character varying, 'failed'::character varying])::text[])`),
]);

/**
 * One Project-level operation package's binding to one Project
 * (`plugins/projectBindings.ts`). Enablement stays the Space/user admission
 * row; this row decides which Projects the package's entries and operations
 * reach. Unbinding keeps the row (status `unbound`) and every plugin-owned
 * row; a later bind reuses it. Owner-level Project authority writes it.
 */
export const officialPluginProjectBindings = pgTable("official_plugin_project_bindings", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	pluginId: varchar("plugin_id", { length: 128 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	status: varchar({ length: 16 }).notNull(),
	boundByUserId: varchar("bound_by_user_id", { length: 36 }),
	boundAt: timestamp("bound_at", { withTimezone: true, mode: 'string' }),
	unboundByUserId: varchar("unbound_by_user_id", { length: 36 }),
	unboundAt: timestamp("unbound_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("official_plugin_project_bindings_plugin_project").using("btree", table.pluginId.asc().nullsLast(), table.projectId.asc().nullsLast()),
	index("official_plugin_project_bindings_space_project_idx").using("btree", table.spaceId.asc().nullsLast(), table.projectId.asc().nullsLast()),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "official_plugin_project_bindings_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId], foreignColumns: [projects.id], name: "official_plugin_project_bindings_project_id_fkey" }).onDelete("cascade"),
	check("official_plugin_project_bindings_status", sql`(status)::text = ANY (ARRAY['bound'::text, 'unbound'::text])`),
	check("official_plugin_project_bindings_plugin_id_non_empty", sql`(plugin_id)::text <> ''::text`),
]);
