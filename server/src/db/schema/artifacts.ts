import { pgTable, index, uniqueIndex, unique, check, foreignKey, varchar, text, boolean, jsonb, timestamp, integer, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import type { TableRef } from "./_types.js";

export function defineArtifacts(refs: {
	proposals: TableRef<"proposals", "id">;
	runs: TableRef<"runs", "id">;
	projectFolders: TableRef<"project_folders", "id" | "spaceId">;
	projects: TableRef<"projects", "id" | "spaceId">;
	fileVersions: TableRef<"file_versions", "id" | "spaceId">;
}) {
	const artifacts = pgTable("artifacts", {
		id: varchar({ length: 36 }).primaryKey().notNull(),
		spaceId: varchar("space_id", { length: 36 }).notNull(),
		runId: varchar("run_id", { length: 36 }),
		proposalId: varchar("proposal_id", { length: 36 }),
		artifactType: varchar("artifact_type", { length: 64 }).notNull(),
		surfaceRole: varchar("surface_role", { length: 32 }).default('user_output').notNull(),
		title: varchar({ length: 512 }).notNull(),
		content: text(),
		storageRef: varchar("storage_ref", { length: 1024 }),
		storagePath: varchar("storage_path", { length: 1024 }),
		mimeType: varchar("mime_type", { length: 256 }),
		exportable: boolean().default(true).notNull(),
		exportFormatsJson: jsonb("export_formats_json").notNull(),
		canonicalFormat: varchar("canonical_format", { length: 64 }),
		preview: boolean().default(false).notNull(),
		relevantPeriodStart: timestamp("relevant_period_start", { withTimezone: true, mode: 'string' }),
		relevantPeriodEnd: timestamp("relevant_period_end", { withTimezone: true, mode: 'string' }),
		createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
		updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
		metadataJson: jsonb("metadata_json"),
		visibility: varchar({ length: 32 }).default('space_shared').notNull(),
		accessLevel: varchar("access_level", { length: 16 }).default('full').notNull(),
		/**
		 * Grant generation of the Artifact's read policy and body: advanced by the `artifacts_access_revision`
		 * trigger (migration 0042) on any change of its Space, Project, owner, visibility, access level, producing
		 * Run, inline content or stored file, and (migration 0043) of the version proof its metadata carries — an
		 * evidence matrix's `source_connection_ids`, a report Archive's `critique_limitations` — by every writer (an
		 * evidence matrix or report Archive rewritten in place among them). An Artifact a Run's text was derived from
		 * is continued in a model context only while it is still at the revision it was released under, or past the
		 * formal critique append alone.
		 */
		accessRevision: integer("access_revision").default(0).notNull(),
		ownerUserId: varchar("owner_user_id", { length: 36 }),
		trustLevel: varchar("trust_level", { length: 32 }),
		projectId: varchar("project_id", { length: 36 }),
		projectFolderId: varchar("project_folder_id", { length: 36 }),
		/**
		 * Generation of the Artifact's Source lineage as other rows give it:
		 * advanced by triggers (migration 0039) whenever a row names this Artifact
		 * as Source content — a Source item's raw, Reader or summary document, a
		 * Source snapshot, a provenance link targeting it, or the research
		 * Operation, report or workflow node Run that produced it. A reader that
		 * holds the row `FOR SHARE` cannot see such an edge appear unnoticed: the
		 * writer waits for it, and a REPEATABLE READ reader whose snapshot predates
		 * the edge fails with 40001 and reads again.
		 */
		lineageRevision: integer("lineage_revision").default(0).notNull(),
		/** The stored original this Artifact shows (`modules/files`, ADR 0041). */
		fileVersionId: varchar("file_version_id", { length: 36 }),
	}, (table): PgTableExtraConfigValue[] => [
		index("ix_artifacts_artifact_type").using("btree", table.artifactType.asc().nullsLast()),
		index("ix_artifacts_space_surface_role").using("btree", table.spaceId.asc().nullsLast(), table.surfaceRole.asc().nullsLast()),
		index("ix_artifacts_owner_user_id").using("btree", table.ownerUserId.asc().nullsLast()),
		index("ix_artifacts_project_id").using("btree", table.projectId.asc().nullsLast()),
		index("ix_artifacts_proposal_id").using("btree", table.proposalId.asc().nullsLast()),
		index("ix_artifacts_run_id").using("btree", table.runId.asc().nullsLast()),
		index("ix_artifacts_space_id").using("btree", table.spaceId.asc().nullsLast()),
		index("ix_artifacts_project_folder_id").using("btree", table.projectFolderId.asc().nullsLast()),
		// One diff, and one output per file name, per host launch attempt: a
		// repeated upload of the same delivery resolves to the row it already
		// made rather than a second artifact.
		uniqueIndex("uq_artifacts_remote_diff_launch").using("btree", table.runId.asc().nullsLast(), sql`(metadata_json->>'launch_id')`).where(sql`artifact_type = 'remote_diff' AND metadata_json->>'launch_id' IS NOT NULL`),
		uniqueIndex("uq_artifacts_remote_output_launch").using("btree", table.runId.asc().nullsLast(), sql`(metadata_json->>'launch_id')`, table.title.asc().nullsLast()).where(sql`artifact_type = 'remote_output' AND metadata_json->>'launch_id' IS NOT NULL`),
		// The same by the uploader's own source key, whatever type a Run's
		// artifact declaration later gives the row (`hosts/runOutputDelivery`):
		// an instance that still looks only at `remote_output` cannot insert a
		// second copy of a retyped file, and no replay can link it to a Task twice.
		uniqueIndex("uq_artifacts_host_output_source").using("btree", table.runId.asc().nullsLast(), sql`(metadata_json->>'launch_id')`, sql`(metadata_json->>'source_filename')`).where(sql`metadata_json->>'source_filename' IS NOT NULL AND metadata_json->>'launch_id' IS NOT NULL`),
		unique("artifacts_id_space_id_key").on(table.id, table.spaceId),
		foreignKey({
				columns: [table.ownerUserId],
				foreignColumns: [users.id],
				name: "artifacts_owner_user_id_fkey"
			}),
		foreignKey({
				columns: [table.proposalId],
				foreignColumns: [refs.proposals().id],
				name: "artifacts_proposal_id_fkey"
			}),
		foreignKey({
				columns: [table.runId],
				foreignColumns: [refs.runs().id],
				name: "artifacts_run_id_fkey"
			}),
		foreignKey({
				columns: [table.spaceId],
				foreignColumns: [spaces.id],
				name: "artifacts_space_id_fkey"
			}),
		foreignKey({
				columns: [table.projectFolderId, table.spaceId],
				foreignColumns: [refs.projectFolders().id, refs.projectFolders().spaceId],
				name: "artifacts_project_folder_id_fkey"
			}),
		foreignKey({
				columns: [table.projectId],
				foreignColumns: [refs.projects().id],
				name: "artifacts_project_id_delete_fkey"
			}).onDelete("set null"),
		foreignKey({
				columns: [table.projectId, table.spaceId],
				foreignColumns: [refs.projects().id, refs.projects().spaceId],
				name: "fk_artifacts_project_id_projects"
			}),
		foreignKey({
				columns: [table.fileVersionId, table.spaceId],
				foreignColumns: [refs.fileVersions().id, refs.fileVersions().spaceId],
				name: "artifacts_file_version_fkey"
			}),
		check("ck_artifacts_storage_path_relative", sql`(storage_path IS NULL) OR ((storage_path)::text !~~ '/%'::text)`),
		check("ck_artifacts_trust_level", sql`(trust_level IS NULL) OR ((trust_level)::text = ANY (ARRAY[('high'::character varying)::text, ('medium'::character varying)::text, ('low'::character varying)::text, ('unknown'::character varying)::text]))`),
		check("ck_artifacts_visibility", sql`visibility IN ('private', 'space_shared', 'selected_users')`),
		check("ck_artifacts_access_level", sql`access_level IN ('full', 'summary')`),
		check("ck_artifacts_surface_role", sql`surface_role IN ('user_output', 'operational', 'system_archive')`),
		check("ck_artifacts_private_owner", sql`visibility = 'space_shared' OR owner_user_id IS NOT NULL`),
		check("ck_artifacts_file_or_path", sql`file_version_id IS NULL OR storage_path IS NULL`),
	]);

	return { artifacts };
}
