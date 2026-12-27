import { pgTable, index, uniqueIndex, unique, check, foreignKey, varchar, text, boolean, integer, jsonb, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import { modelProviders } from "./providers.js";
import { hosts } from "./hosts.js";
import type { TableRef } from "./_types.js";

export function defineAgents(refs: {
	projects: TableRef<"projects", "id" | "spaceId">;
	activityRecords: TableRef<"activity_records", "id">;
	proposals: TableRef<"proposals", "id">;
	workspaceLocations: TableRef<"workspace_locations", "id">;
}) {
	const agents = pgTable("agents", {
		id: varchar({ length: 36 }).primaryKey().notNull(),
		spaceId: varchar("space_id", { length: 36 }).notNull(),
		projectId: varchar("project_id", { length: 36 }),
		// Content ACL and Project-local Agent policy scope, independent of execution.
		accessProjectId: varchar("access_project_id", { length: 36 }),
		ownerUserId: varchar("owner_user_id", { length: 36 }),
		noteAccess: varchar("note_access", { length: 12 }),
		noteFolderId: varchar("note_folder_id", { length: 36 }),
		noteGrantRevision: integer("note_grant_revision").default(0).notNull(),
		name: varchar({ length: 256 }).notNull(),
		description: text(),
		roleInstruction: text("role_instruction"),
		status: varchar({ length: 32 }).notNull(),
		agentKind: varchar("agent_kind", { length: 32 }).default('standard').notNull(),
		currentVersionId: varchar("current_version_id", { length: 36 }),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
		visibility: varchar({ length: 32 }).notNull(),
		accessLevel: varchar("access_level", { length: 16 }).default('full').notNull(),
		// Provenance only: the catalog Agent role (and its version) this Agent
		// was created from. Never read to assemble runtime configuration.
		sourceRoleId: varchar("source_role_id", { length: 128 }),
		sourceRoleVersionId: varchar("source_role_version_id", { length: 128 }),
	}, (table): PgTableExtraConfigValue[] => [
		check("ck_agents_note_access", sql`note_access IN ('off', 'read', 'write')`),
		check("ck_agents_source_role_pair", sql`(source_role_id IS NULL) = (source_role_version_id IS NULL)`),
		index("ix_agents_agent_kind").using("btree", table.agentKind.asc().nullsLast()),
		index("ix_agents_current_version_id").using("btree", table.currentVersionId.asc().nullsLast()),
		index("ix_agents_owner_user_id").using("btree", table.ownerUserId.asc().nullsLast()),
		index("ix_agents_access_project_id").using("btree", table.accessProjectId.asc().nullsLast()),
		foreignKey({ columns: [table.accessProjectId, table.spaceId], foreignColumns: [refs.projects().id, refs.projects().spaceId], name: "fk_agents_access_project" }),
		index("ix_agents_project_id").using("btree", table.projectId.asc().nullsLast()),
		index("ix_agents_space_id").using("btree", table.spaceId.asc().nullsLast()),
		index("ix_agents_status").using("btree", table.status.asc().nullsLast()),
		// One Assistant per Project, plus one for the Space itself. Two indexes
		// rather than one over `(space_id, project_id)`, because a NULL project_id
		// does not collide in a composite unique index — the Space-level instance
		// would be unconstrained, which is the one the `/home` chat depends on.
		uniqueIndex("uq_agents_system_assistant_per_space").using("btree", table.spaceId.asc().nullsLast()).where(sql`(((agent_kind)::text = 'system_assistant'::text) AND ((status)::text = 'active'::text) AND (project_id IS NULL))`),
		uniqueIndex("uq_agents_system_assistant_per_project").using("btree", table.spaceId.asc().nullsLast(), table.projectId.asc().nullsLast()).where(sql`(((agent_kind)::text = 'system_assistant'::text) AND ((status)::text = 'active'::text) AND (project_id IS NOT NULL))`),
		uniqueIndex("uq_agents_system_source_post_processor_per_space").using("btree", table.spaceId.asc().nullsLast()).where(sql`(((agent_kind)::text = 'system_source_post_processor'::text) AND ((status)::text = 'active'::text))`),
		uniqueIndex("uq_agents_system_source_annotator_per_space").using("btree", table.spaceId.asc().nullsLast()).where(sql`(((agent_kind)::text = 'system_source_annotator'::text) AND ((status)::text = 'active'::text))`),
		uniqueIndex("uq_agents_system_research_per_space").using("btree", table.spaceId.asc().nullsLast()).where(sql`(((agent_kind)::text = 'system_research'::text) AND ((status)::text = 'active'::text))`),
		foreignKey({
				columns: [table.ownerUserId],
				foreignColumns: [users.id],
				name: "agents_owner_user_id_fkey"
			}),
		foreignKey({
				columns: [table.spaceId],
				foreignColumns: [spaces.id],
				name: "agents_space_id_fkey"
			}),
		foreignKey({
				columns: [table.projectId, table.spaceId],
				foreignColumns: [refs.projects().id, refs.projects().spaceId],
				name: "fk_agents_project_id_projects"
			}),
		foreignKey({
				columns: [table.currentVersionId, table.id, table.spaceId],
				foreignColumns: [agentVersions.id, agentVersions.agentId, agentVersions.spaceId],
				name: "fk_agents_current_version_id_agent_versions"
			}),
		unique("uq_agents_space_id_id").on(table.id, table.spaceId),
		check("ck_agents_agent_kind", sql`(agent_kind)::text = ANY (ARRAY[('standard'::character varying)::text, ('system_assistant'::character varying)::text, ('system_source_post_processor'::character varying)::text, ('system_source_annotator'::character varying)::text, ('system_research'::character varying)::text])`),
		check("ck_agents_status", sql`(status)::text = ANY (ARRAY[('active'::character varying)::text, ('inactive'::character varying)::text, ('archived'::character varying)::text, ('disabled'::character varying)::text])`),
		check("ck_agents_visibility", sql`visibility IN ('private', 'space_shared', 'selected_users')`),
		check("ck_agents_access_level", sql`access_level IN ('full', 'summary')`),
		check("ck_agents_private_owner", sql`visibility = 'space_shared' OR owner_user_id IS NOT NULL`),
	]);

	const actors = pgTable("actors", {
		id: varchar({ length: 36 }).primaryKey().notNull(),
		spaceId: varchar("space_id", { length: 36 }),
		actorType: varchar("actor_type", { length: 32 }).notNull(),
		userId: varchar("user_id", { length: 36 }),
		agentId: varchar("agent_id", { length: 36 }),
		serviceName: varchar("service_name", { length: 128 }),
		displayName: varchar("display_name", { length: 256 }),
		status: varchar({ length: 32 }).default('active').notNull(),
		metadataJson: jsonb("metadata_json").notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
	}, (table): PgTableExtraConfigValue[] => [
		index("ix_actors_actor_type").using("btree", table.actorType.asc().nullsLast()),
		index("ix_actors_agent_id").using("btree", table.agentId.asc().nullsLast()),
		index("ix_actors_service_name").using("btree", table.serviceName.asc().nullsLast()),
		index("ix_actors_space_id").using("btree", table.spaceId.asc().nullsLast()),
		index("ix_actors_status").using("btree", table.status.asc().nullsLast()),
		index("ix_actors_user_id").using("btree", table.userId.asc().nullsLast()),
		// One identity per person and per service in a Space. Do not rely on
		// insert-on-conflict without these. Two concurrent first writes for the
		// same person would produce two actors, and every audit row after that
		// would name one of them at random.
		uniqueIndex("uq_actors_user_per_space").using("btree", table.spaceId.asc().nullsLast(), table.userId.asc().nullsLast()).where(sql`actor_type = 'user' AND status = 'active'`),
		uniqueIndex("uq_actors_service_per_space").using("btree", table.spaceId.asc().nullsLast(), table.actorType.asc().nullsLast(), table.serviceName.asc().nullsLast()).where(sql`service_name IS NOT NULL AND status = 'active'`),
		foreignKey({
				columns: [table.agentId],
				foreignColumns: [agents.id],
				name: "actors_agent_id_fkey"
			}),
		foreignKey({
				columns: [table.spaceId],
				foreignColumns: [spaces.id],
				name: "actors_space_id_fkey"
			}),
		foreignKey({
				columns: [table.userId],
				foreignColumns: [users.id],
				name: "actors_user_id_fkey"
			}),
		check("ck_actors_actor_type", sql`(actor_type)::text = ANY (ARRAY[('user'::character varying)::text, ('agent'::character varying)::text, ('system'::character varying)::text, ('automation'::character varying)::text, ('connector'::character varying)::text, ('integration'::character varying)::text, ('service'::character varying)::text, ('job'::character varying)::text])`),
		check("ck_actors_status", sql`(status)::text = ANY (ARRAY[('active'::character varying)::text, ('disabled'::character varying)::text, ('archived'::character varying)::text])`),
	]);

	const agentVersions = pgTable("agent_versions", {
		id: varchar({ length: 36 }).primaryKey().notNull(),
		agentId: varchar("agent_id", { length: 36 }).notNull(),
		spaceId: varchar("space_id", { length: 36 }).notNull(),
		versionLabel: varchar("version_label", { length: 64 }).notNull(),
		systemPrompt: text("system_prompt"),
		promptProvenanceJson: jsonb("prompt_provenance_json"),
		riskLevel: varchar("risk_level", { length: 16 }).default('medium').notNull(),
		maxRunTimeSeconds: integer("max_run_time_seconds").default(300).notNull(),
		contextPolicyJson: jsonb("context_policy_json").notNull(),
		memoryPolicyJson: jsonb("memory_policy_json").notNull(),
		capabilitiesJson: jsonb("capabilities_json").notNull(),
		toolPermissionsJson: jsonb("tool_permissions_json").notNull(),
		toolPolicyJson: jsonb("tool_policy_json").default({}).notNull(),
		outputPolicyJson: jsonb("output_policy_json").default({}).notNull(),
		scheduleConfigJson: jsonb("schedule_config_json").default({}).notNull(),
		outputSchemaJson: jsonb("output_schema_json").default({}).notNull(),
		sourceProposalId: varchar("source_proposal_id", { length: 36 }),
		sourceActivityId: varchar("source_activity_id", { length: 36 }),
		/**
		 * Set when this version is a materialization of a managed seed, naming
		 * which seed. Non-null means "keep me in step with it"; null means the
		 * instance has been given a version of its own and must be left alone.
		 * Without it, re-materializing the seed would silently overwrite work a
		 * person or an evolution proposal did on one Project's Assistant.
		 */
		followsSeedKey: varchar("follows_seed_key", { length: 128 }),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		publishedAt: timestamp("published_at", { withTimezone: true, mode: 'string' }),
		archivedAt: timestamp("archived_at", { withTimezone: true, mode: 'string' }),
	}, (table): PgTableExtraConfigValue[] => [
		index("ix_agent_versions_agent_id").using("btree", table.agentId.asc().nullsLast()),
		index("ix_agent_versions_source_activity_id").using("btree", table.sourceActivityId.asc().nullsLast()),
		index("ix_agent_versions_source_proposal_id").using("btree", table.sourceProposalId.asc().nullsLast()),
		index("ix_agent_versions_space_id").using("btree", table.spaceId.asc().nullsLast()),
		foreignKey({
				columns: [table.agentId],
				foreignColumns: [agents.id],
				name: "agent_versions_agent_id_fkey"
			}),
		foreignKey({
				columns: [table.spaceId],
				foreignColumns: [spaces.id],
				name: "agent_versions_space_id_fkey"
			}),
		foreignKey({
				columns: [table.sourceActivityId],
				foreignColumns: [refs.activityRecords().id],
				name: "fk_agent_versions_source_activity_id_activity_records"
			}).onDelete("set null"),
		foreignKey({
				columns: [table.sourceProposalId],
				foreignColumns: [refs.proposals().id],
				name: "fk_agent_versions_source_proposal_id_proposals"
			}).onDelete("set null"),
		unique("uq_agent_versions_id_agent_space").on(table.id, table.agentId, table.spaceId),
		unique("uq_agent_versions_agent_label").on(table.agentId, table.versionLabel),
		check("ck_agent_versions_risk_level", sql`risk_level IN ('low', 'medium', 'high', 'critical')`),
		check("ck_agent_versions_max_run_time_seconds", sql`max_run_time_seconds BETWEEN 1 AND 3600`),
	]);

	const agentRuntimeProfiles = pgTable("agent_runtime_profiles", {
		id: varchar({ length: 36 }).primaryKey().notNull(),
		spaceId: varchar("space_id", { length: 36 }).notNull(),
		agentId: varchar("agent_id", { length: 36 }).notNull(),
		executionHostId: varchar("execution_host_id", { length: 36 }),
		workspaceLocationId: varchar("workspace_location_id", { length: 36 }),
		workspaceMode: varchar("workspace_mode", { length: 16 }),
		runtimeInstallation: varchar("runtime_installation", { length: 64 }),
		name: varchar({ length: 128 }).notNull(),
		runtimeKey: varchar("runtime_key", { length: 64 }).notNull(),
		backendMode: varchar("backend_mode", { length: 32 }).notNull(),
		modelProviderId: varchar("model_provider_id", { length: 36 }),
		modelName: varchar("model_name", { length: 256 }),
		runtimeConfigJson: jsonb("runtime_config_json").default({}).notNull(),
		runtimePolicyJson: jsonb("runtime_policy_json").default({}).notNull(),
		enabled: boolean().default(true).notNull(),
		isDefault: boolean("is_default").default(false).notNull(),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
	}, (table): PgTableExtraConfigValue[] => [
		index("ix_agent_runtime_profiles_agent_id").using("btree", table.agentId.asc().nullsLast()),
		index("ix_agent_runtime_profiles_model_provider_id").using("btree", table.modelProviderId.asc().nullsLast()),
		index("ix_agent_runtime_profiles_space_id").using("btree", table.spaceId.asc().nullsLast()),
		uniqueIndex("uq_agent_runtime_profiles_default_per_agent").using("btree", table.agentId.asc().nullsLast()).where(sql`(is_default = true)`),
		foreignKey({
				columns: [table.agentId, table.spaceId],
				foreignColumns: [agents.id, agents.spaceId],
				name: "agent_runtime_profiles_agent_scope_fkey"
			}).onDelete("cascade"),
		foreignKey({
				columns: [table.modelProviderId],
				foreignColumns: [modelProviders.id],
				name: "agent_runtime_profiles_model_provider_id_fkey"
			}),
		foreignKey({
				columns: [table.executionHostId],
				foreignColumns: [hosts.id],
				name: "agent_runtime_profiles_execution_host_id_fkey"
			}),
		foreignKey({
				columns: [table.workspaceLocationId],
				foreignColumns: [refs.workspaceLocations().id],
				name: "agent_runtime_profiles_workspace_location_id_fkey"
			}),
		foreignKey({
			columns: [table.spaceId],
			foreignColumns: [spaces.id],
			name: "agent_runtime_profiles_space_id_fkey"
		}).onDelete("cascade"),
		unique("uq_agent_runtime_profiles_id_space_agent").on(table.id, table.spaceId, table.agentId),
		unique("uq_agent_runtime_profiles_agent_name").on(table.agentId, table.name),
		check("ck_agent_runtime_profiles_workspace_mode", sql`workspace_mode IS NULL OR workspace_mode IN ('location', 'managed')`),
		check("ck_agent_runtime_profiles_runtime_key", sql`length(btrim(runtime_key)) > 0`),
		check("ck_agent_runtime_profiles_backend_mode", sql`backend_mode IN ('runtime_native', 'model_provider')`),
		check("ck_agent_runtime_profiles_backend_binding", sql`(backend_mode = 'runtime_native' AND model_provider_id IS NULL AND model_name IS NULL) OR (backend_mode = 'model_provider' AND model_provider_id IS NOT NULL AND model_name IS NOT NULL AND length(btrim(model_name)) > 0 AND execution_host_id IS NOT NULL)`),
		check("ck_agent_runtime_profiles_default_enabled", sql`NOT is_default OR enabled`),
		check("ck_agent_runtime_profiles_host_binding", sql`
		(execution_host_id IS NULL) = (runtime_installation IS NULL)
		AND (execution_host_id IS NULL) = (workspace_mode IS NULL)
		AND (workspace_mode <> 'location' OR workspace_location_id IS NOT NULL)
		AND (workspace_mode <> 'managed' OR workspace_location_id IS NULL)
	`),
	]);

	return { agents, actors, agentVersions, agentRuntimeProfiles };
}
