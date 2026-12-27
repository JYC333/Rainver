import { sql } from "drizzle-orm";
import { pgTable, varchar, text, integer, boolean, jsonb, timestamp, primaryKey, uniqueIndex, index, foreignKey, check, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { projects, runs, sessions } from "./coreSchemaTables.js";
import { notes } from "./knowledge.js";
import { users } from "./auth.js";

/**
 * Project work documents (`.agent/modules/project-work-docs.md`). The documents
 * are ordinary Notes; these tables hold the per-Project setting, the captured
 * changes waiting to be organised, which Notes are work documents and the
 * background jobs.
 */

/** One row per Project. Rows for Projects older than the feature are inserted by its migration. */
export const projectWorkDocSettings = pgTable("project_work_doc_settings", {
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	enabled: boolean().default(true).notNull(),
	/** Pinned per Project; a later structure is switched only after a person confirms it. */
	structureVersion: varchar("structure_version", { length: 32 }).notNull(),
	/** The method release this Project last saw; compatible corrections apply to every Project. */
	methodRelease: varchar("method_release", { length: 32 }).notNull(),
	/** Conversations before this time are only processed by an explicit backfill. */
	historyBoundaryAt: timestamp("history_boundary_at", { withTimezone: true, mode: "string" }).notNull(),
	folderId: varchar("folder_id", { length: 36 }),
	consolidationProviderId: varchar("consolidation_provider_id", { length: 36 }),
	consolidationModel: varchar("consolidation_model", { length: 200 }),
	/** What organises: `api` (the provider above, or the Space's task policy) or `agent` (one named Agent and its runtime Profile). */
	executor: varchar({ length: 8 }).default("api").notNull(),
	executorAgentId: varchar("executor_agent_id", { length: 36 }),
	executorProfileId: varchar("executor_profile_id", { length: 36 }),
	/** The model of that Profile's runtime chosen for organising; null follows the Agent's default. */
	executorModel: varchar("executor_model", { length: 256 }),
	/** Which runtime, provider and Host that model was chosen on (`executor.ts`): it never carries over to another. */
	executorModelBinding: varchar("executor_model_binding", { length: 64 }),
	/** Groups in the order they opened (`WorkDocGroupSchema`): 1–8; one an earlier release opened may be 10 or later (90–99 are retrospectives and deprecated documents). */
	groupsJson: jsonb("groups_json").default([]).notNull(),
	/**
	 * The one thing the system will do by itself about records that wait (`recovery.ts`): due when, for whom and on
	 * exactly which executor. The queued job is only its alarm: replaced or cleared here, an earlier one does nothing.
	 */
	recoveryJson: jsonb("recovery_json"),
	/** When a person last turned organisation on or changed what organises; failures before it no longer count. */
	automationSince: timestamp("automation_since", { withTimezone: true, mode: "string" }),
	initializedAt: timestamp("initialized_at", { withTimezone: true, mode: "string" }),
	/** When the background last looked whether the documents themselves need upkeep (`upkeep.ts`). */
	upkeepCheckedAt: timestamp("upkeep_checked_at", { withTimezone: true, mode: "string" }),
	revision: integer().default(1).notNull(),
	updatedByUserId: varchar("updated_by_user_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.spaceId, table.projectId], name: "project_work_doc_settings_pkey" }),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_settings_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.updatedByUserId], foreignColumns: [users.id], name: "project_work_doc_settings_updated_by_fkey" }).onDelete("set null"),
	check("ck_project_work_doc_settings_groups_array", sql`jsonb_typeof(groups_json) = 'array'`),
	check("ck_project_work_doc_settings_revision", sql`revision >= 1`),
	check("ck_project_work_doc_settings_executor", sql`(executor = 'api' AND executor_agent_id IS NULL AND executor_profile_id IS NULL) OR (executor = 'agent' AND executor_agent_id IS NOT NULL AND executor_profile_id IS NOT NULL)`),
	check("ck_project_work_doc_settings_executor_model", sql`(executor_model IS NULL AND executor_model_binding IS NULL) OR (executor = 'agent' AND executor_model IS NOT NULL AND executor_model_binding IS NOT NULL)`),
]);

/** A captured change. Content never reaches a wider audience than the conversation it came from. */
export const projectWorkDocEntries = pgTable("project_work_doc_entries", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	kind: varchar({ length: 24 }).notNull(),
	summary: text().notNull(),
	detail: text(),
	topic: varchar({ length: 80 }),
	/** `conversation` (captured live), `backfill` (extracted later) or `shared` (a confirmed private entry). */
	sourceKind: varchar("source_kind", { length: 16 }).notNull(),
	sourceSessionId: varchar("source_session_id", { length: 36 }),
	sourceRunId: varchar("source_run_id", { length: 36 }),
	sourceMessageId: varchar("source_message_id", { length: 36 }),
	sourceEntryId: varchar("source_entry_id", { length: 36 }),
	sourceOccurredAt: timestamp("source_occurred_at", { withTimezone: true, mode: "string" }).notNull(),
	/** `project`: every Project reader read the source. `private`: only `owner_user_id` reads it. */
	audience: varchar({ length: 16 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }),
	capturedByRunId: varchar("captured_by_run_id", { length: 36 }),
	capturedByAgentId: varchar("captured_by_agent_id", { length: 36 }),
	status: varchar({ length: 16 }).default("pending").notNull(),
	jobId: varchar("job_id", { length: 36 }),
	attemptCount: integer("attempt_count").default(0).notNull(),
	/** After a failure, no automatic organisation takes the entry before this time; a person's request does. */
	retryAfter: timestamp("retry_after", { withTimezone: true, mode: "string" }),
	reviewReason: varchar("review_reason", { length: 32 }),
	suggestionJson: jsonb("suggestion_json"),
	appliedNoteId: varchar("applied_note_id", { length: 36 }),
	appliedVersion: integer("applied_version"),
	dedupeKey: varchar("dedupe_key", { length: 64 }).notNull(),
	decidedByUserId: varchar("decided_by_user_id", { length: 36 }),
	decidedAt: timestamp("decided_at", { withTimezone: true, mode: "string" }),
	/** Why a private entry is not the Project's (`admission.ts`); null on a Project entry, and on one written before reasons were kept. */
	restriction: varchar({ length: 32 }),
	/** What its turn held that was somebody's own, admitted or not: kind, owner and binding, never content. */
	heldSourcesJson: jsonb("held_sources_json").default([]).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	// Not unique: the same words are a duplicate only while no later entry of the same kind and topic came in between
	// (a decision changed and later changed back is recorded again); `insertEntries` decides under the setting row's lock.
	index("ix_project_work_doc_entries_dedupe").on(table.spaceId, table.projectId, table.dedupeKey),
	index("ix_project_work_doc_entries_status").on(table.spaceId, table.projectId, table.status, table.createdAt),
	index("ix_project_work_doc_entries_job").on(table.spaceId, table.jobId).where(sql`job_id IS NOT NULL`),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_entries_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "project_work_doc_entries_owner_fkey" }).onDelete("cascade"),
	check("ck_project_work_doc_entries_kind", sql`kind IN ('decision','rationale','rejected','open_question','continuation','research','design','conclusion','rule','material','process','insight','lesson')`),
	check("ck_project_work_doc_entries_status", sql`status IN ('pending','claimed','applied','needs_review','unplaced','discarded')`),
	check("ck_project_work_doc_entries_audience", sql`audience IN ('project','private')`),
	check("ck_project_work_doc_entries_private_owner", sql`audience <> 'private' OR owner_user_id IS NOT NULL`),
	check("ck_project_work_doc_entries_source_kind", sql`source_kind IN ('conversation','backfill','shared')`),
	check("ck_project_work_doc_entries_claim", sql`(status = 'claimed') = (job_id IS NOT NULL)`),
	check("ck_project_work_doc_entries_private_unapplied", sql`audience = 'project' OR applied_note_id IS NULL`),
	check("ck_project_work_doc_entries_restriction", sql`restriction IS NULL OR restriction IN ('mail_not_shared','private_source','confidential','source_unresolved','conversation_audience')`),
	check("ck_project_work_doc_entries_held_sources", sql`jsonb_typeof(held_sources_json) = 'array'`),
]);

/**
 * A document directory of its own beside the Project's main one: work with its own goal and acceptance that ran long
 * enough to outgrow it. Same structure (00, 01, 02, groups, 90), its own numbers, in a folder inside the main one.
 */
export const projectWorkDocCollections = pgTable("project_work_doc_collections", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	name: varchar({ length: 40 }).notNull(),
	goal: text().notNull(),
	acceptance: text().notNull(),
	folderId: varchar("folder_id", { length: 36 }),
	groupsJson: jsonb("groups_json").default([]).notNull(),
	/** The three conditions it was opened on, each with what showed it, and the entries behind them; null when a person asked for it. */
	evidenceJson: jsonb("evidence_json"),
	createdByUserId: varchar("created_by_user_id", { length: 36 }),
	createdByRunId: varchar("created_by_run_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_project_work_doc_collections_name").on(table.spaceId, table.projectId, table.name),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_collections_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.createdByUserId], foreignColumns: [users.id], name: "project_work_doc_collections_created_by_fkey" }).onDelete("set null"),
	check("ck_project_work_doc_collections_groups_array", sql`jsonb_typeof(groups_json) = 'array'`),
]);

/**
 * What was done to the documents as a whole — written, renamed, merged, split, deprecated, moved to a directory of its
 * own — by whom and why. The words themselves are in each Note's own history. `request_key` makes one request of a turn one change.
 */
export const projectWorkDocChanges = pgTable("project_work_doc_changes", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	noteId: varchar("note_id", { length: 36 }),
	action: varchar({ length: 24 }).notNull(),
	/** Titles, numbers, versions and the other documents concerned; never their text. */
	detailJson: jsonb("detail_json").default({}).notNull(),
	reason: text(),
	actorUserId: varchar("actor_user_id", { length: 36 }),
	runId: varchar("run_id", { length: 36 }),
	requestKey: varchar("request_key", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_work_doc_changes_project").on(table.spaceId, table.projectId, table.createdAt),
	uniqueIndex("uq_project_work_doc_changes_request").on(table.spaceId, table.projectId, table.requestKey).where(sql`request_key IS NOT NULL`),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_changes_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.actorUserId], foreignColumns: [users.id], name: "project_work_doc_changes_actor_fkey" }).onDelete("set null"),
	check("ck_project_work_doc_changes_action", sql`action IN ('write','rename','merge','split','deprecate','open_directory','move','withdraw')`),
]);

/** Which Notes are this Project's work documents; only these receive system writes. */
export const projectWorkDocDocuments = pgTable("project_work_doc_documents", {
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	noteId: varchar("note_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	/** The directory of its own it belongs to; null for the Project's main one. */
	collectionId: varchar("collection_id", { length: 36 }),
	/** `00`…`09`, `10`…`89`, `90`…`99`, `P` for a dated parallel piece, or `100`…`999` for a group an earlier release opened after the eighth. */
	slotCode: varchar("slot_code", { length: 8 }).notNull(),
	groupNumber: integer("group_number"),
	status: varchar({ length: 16 }).default("active").notNull(),
	/** Since when another document has its place (`00`, `X0` …): it keeps its number, links, history and readers, and is nobody's present home or lead (`places.ts`). */
	supersededAt: timestamp("superseded_at", { withTimezone: true, mode: "string" }),
	structureVersion: varchar("structure_version", { length: 32 }).notNull(),
	/**
	 * `{ [blockId]: { hash, entry_ids } }`: the top-level blocks the organiser wrote, each with the hash of its
	 * content as written. A block whose current content still has that hash was not changed by anyone since; any
	 * other block is a person's, reworded only when nothing it says is lost.
	 */
	systemBlocksJson: jsonb("system_blocks_json").default({}).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.spaceId, table.noteId], name: "project_work_doc_documents_pkey" }),
	check("ck_project_work_doc_documents_system_blocks", sql`jsonb_typeof(system_blocks_json) = 'object'`),
	index("ix_project_work_doc_documents_project").on(table.spaceId, table.projectId, table.slotCode),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_documents_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.noteId, table.spaceId], foreignColumns: [notes.objectId, notes.spaceId], name: "project_work_doc_documents_note_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.collectionId], foreignColumns: [projectWorkDocCollections.id], name: "project_work_doc_documents_collection_fkey" }),
	check("ck_project_work_doc_documents_status", sql`status IN ('active','deprecated')`),
	check("ck_project_work_doc_documents_group", sql`group_number IS NULL OR (group_number BETWEEN 1 AND 99 AND group_number <> 9)`),
]);

/**
 * What a document was written from that is one person's own, while only they read the Project. Until `released_at` the
 * document is private to that person, so nobody who joins later reads it before they allow it (`documentSources.ts`).
 *
 * It is also what a directory's name, goal and acceptance and a group's title and grounds are kept back by, so a row
 * outlives its document: `note_id` is no foreign key, and where the document stood is kept with it. That a document is
 * gone releases nothing; only its owner does.
 */
export const projectWorkDocSources = pgTable("project_work_doc_sources", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	noteId: varchar("note_id", { length: 36 }).notNull(),
	/** Where the document stood when it was first held: its directory (null: the main documents), number and group. Null number or group: not known. */
	collectionId: varchar("collection_id", { length: 36 }),
	slotCode: varchar("slot_code", { length: 8 }),
	groupNumber: integer("group_number"),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	/** `mail` (with its connection), or `private` for the person's other own content. */
	kind: varchar({ length: 16 }).notNull(),
	/** A snapshot, like a consent's: a forgotten mailbox leaves it standing. */
	connectionId: varchar("connection_id", { length: 36 }),
	grantId: varchar("grant_id", { length: 36 }),
	/** Who could read the document before it was held, as it is again once released. */
	previousVisibility: varchar("previous_visibility", { length: 16 }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	releasedAt: timestamp("released_at", { withTimezone: true, mode: "string" }),
	releasedByUserId: varchar("released_by_user_id", { length: 36 }),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_project_work_doc_sources").on(table.noteId, table.ownerUserId, table.kind, sql`COALESCE(${table.connectionId}, '')`),
	index("ix_project_work_doc_sources_held").on(table.spaceId, table.projectId, table.ownerUserId).where(sql`released_at IS NULL`),
	index("ix_project_work_doc_sources_place").on(table.spaceId, table.projectId, table.collectionId),
	foreignKey({ columns: [table.collectionId], foreignColumns: [projectWorkDocCollections.id], name: "project_work_doc_sources_collection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_sources_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "project_work_doc_sources_owner_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.releasedByUserId], foreignColumns: [users.id], name: "project_work_doc_sources_released_by_fkey" }).onDelete("set null"),
	check("ck_project_work_doc_sources_kind", sql`kind IN ('mail','private')`),
]);

/** Turns that were given a held document, or a record resting on one person's own content: what they say may come from it for as long as its owner has not released it. */
export const projectWorkDocDeliveries = pgTable("project_work_doc_deliveries", {
	runId: varchar("run_id", { length: 36 }).notNull(),
	resourceType: varchar("resource_type", { length: 16 }).notNull(),
	resourceId: varchar("resource_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: "string" }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.runId, table.resourceType, table.resourceId], name: "project_work_doc_deliveries_pkey" }),
	index("ix_project_work_doc_deliveries_resource").on(table.resourceId),
	foreignKey({ columns: [table.runId, table.spaceId], foreignColumns: [runs.id, runs.spaceId], name: "project_work_doc_deliveries_run_fkey" }).onDelete("cascade"),
	check("ck_project_work_doc_deliveries_type", sql`resource_type IN ('note','entry')`),
]);

/**
 * What a person said is confidential in a Project conversation: the whole of it, one message, a passage of one, or one
 * mail read into it. It keeps that range, and what is said from it, out of what the Project records, until lifted.
 */
export const projectConfidentialMarks = pgTable("project_confidential_marks", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	kind: varchar({ length: 16 }).notNull(),
	sessionId: varchar("session_id", { length: 36 }).notNull(),
	messageId: varchar("message_id", { length: 36 }),
	/** The words of the marked passage as the message has them. */
	excerpt: text(),
	mailMessageId: varchar("mail_message_id", { length: 64 }),
	createdByRunId: varchar("created_by_run_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	liftedAt: timestamp("lifted_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_project_confidential_marks_session").on(table.spaceId, table.sessionId).where(sql`lifted_at IS NULL`),
	index("ix_project_confidential_marks_owner").on(table.spaceId, table.projectId, table.ownerUserId),
	uniqueIndex("uq_project_confidential_marks_live").on(table.sessionId, table.ownerUserId, table.kind, sql`COALESCE(${table.messageId}, '')`, sql`COALESCE(${table.mailMessageId}, '')`, sql`md5(COALESCE(${table.excerpt}, ''))`).where(sql`lifted_at IS NULL`),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_confidential_marks_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.sessionId], foreignColumns: [sessions.id], name: "project_confidential_marks_session_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "project_confidential_marks_owner_fkey" }).onDelete("cascade"),
	check("ck_project_confidential_marks_kind", sql`(kind = 'conversation' AND message_id IS NULL AND excerpt IS NULL AND mail_message_id IS NULL)
		OR (kind = 'message' AND message_id IS NOT NULL AND excerpt IS NULL AND mail_message_id IS NULL)
		OR (kind = 'excerpt' AND message_id IS NOT NULL AND excerpt IS NOT NULL AND mail_message_id IS NULL)
		OR (kind = 'mail' AND mail_message_id IS NOT NULL AND message_id IS NULL AND excerpt IS NULL)`),
]);

/**
 * One person's authorised backfill: a range and a scope on one frozen executor, read batch by batch. The cursor is
 * the last thing whose entries are stored, so a stopped, failed or restarted backfill goes on right behind it.
 */
export const projectWorkDocBackfills = pgTable("project_work_doc_backfills", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	requestedByUserId: varchar("requested_by_user_id", { length: 36 }).notNull(),
	scope: varchar({ length: 16 }).notNull(),
	rangeFrom: timestamp("range_from", { withTimezone: true, mode: "string" }).notNull(),
	rangeTo: timestamp("range_to", { withTimezone: true, mode: "string" }).notNull(),
	status: varchar({ length: 16 }).notNull(),
	reason: varchar({ length: 64 }),
	errorCode: varchar("error_code", { length: 64 }),
	/** The executor the person agreed to; a batch never runs on another. */
	routeHash: varchar("route_hash", { length: 64 }).notNull(),
	credentialHash: varchar("credential_hash", { length: 64 }).notNull(),
	/** The message reached, by its full-precision time and id. `cursor_offset` null: read in full; else the next character of it. */
	cursorAt: timestamp("cursor_at", { withTimezone: true, mode: "string" }),
	cursorMessageId: varchar("cursor_message_id", { length: 36 }),
	cursorOffset: integer("cursor_offset"),
	/** What a partly read message said: once it says something else it is read from its start. */
	cursorHash: varchar("cursor_hash", { length: 64 }),
	messagesTotal: integer("messages_total").default(0).notNull(),
	messagesDone: integer("messages_done").default(0).notNull(),
	charsLeft: integer("chars_left").default(0).notNull(),
	batchesDone: integer("batches_done").default(0).notNull(),
	entriesFound: integer("entries_found").default(0).notNull(),
	/** Ids of conversations left out as restricted; only their number is shown. */
	skippedSessionsJson: jsonb("skipped_sessions_json").default([]).notNull(),
	/** Only these conversations: ones an earlier backfill left out and that may be read now (`recheck.ts`). Null: all of the range. */
	onlySessionsJson: jsonb("only_sessions_json"),
	/** The Run the person's request started: every later batch is its child, so all of them answer to that request. */
	rootRunId: varchar("root_run_id", { length: 36 }),
	currentJobId: varchar("current_job_id", { length: 36 }),
	/** Failures in a row, and availability checks in a row. */
	failures: integer().default(0).notNull(),
	checks: integer().default(0).notNull(),
	nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "string" }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).notNull(),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_project_work_doc_backfills_open").on(table.spaceId, table.projectId, table.requestedByUserId).where(sql`status IN ('active','waiting')`),
	index("ix_project_work_doc_backfills_project").on(table.spaceId, table.projectId, table.createdAt),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_backfills_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.requestedByUserId], foreignColumns: [users.id], name: "project_work_doc_backfills_requested_by_fkey" }).onDelete("cascade"),
	check("ck_project_work_doc_backfills_scope", sql`scope IN ('project','own')`),
	check("ck_project_work_doc_backfills_status", sql`status IN ('active','waiting','stopped','completed','cancelled')`),
	check("ck_project_work_doc_backfills_range", sql`range_from < range_to`),
	check("ck_project_work_doc_backfills_cursor", sql`(cursor_at IS NULL) = (cursor_message_id IS NULL) AND (cursor_offset IS NULL OR (cursor_offset > 0 AND cursor_hash IS NOT NULL AND cursor_at IS NOT NULL))`),
]);

/** One background organisation or backfill. At most one is active per Project. */
export const projectWorkDocJobs = pgTable("project_work_doc_jobs", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	kind: varchar({ length: 16 }).notNull(),
	status: varchar({ length: 16 }).notNull(),
	runId: varchar("run_id", { length: 36 }),
	/** The backfill this job is one batch of; null on one asked for before a request read its whole range. */
	backfillId: varchar("backfill_id", { length: 36 }),
	/** `executionIdentity.ts`: where the job's content went and who paid, and with which credential. A retry runs only on the same. */
	routeHash: varchar("route_hash", { length: 64 }),
	credentialHash: varchar("credential_hash", { length: 64 }),
	requestedByUserId: varchar("requested_by_user_id", { length: 36 }).notNull(),
	trigger: varchar({ length: 16 }).notNull(),
	entryCount: integer("entry_count").default(0).notNull(),
	rangeFrom: timestamp("range_from", { withTimezone: true, mode: "string" }),
	rangeTo: timestamp("range_to", { withTimezone: true, mode: "string" }),
	truncatedAt: timestamp("truncated_at", { withTimezone: true, mode: "string" }),
	resultJson: jsonb("result_json"),
	errorCode: varchar("error_code", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).notNull(),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: "string" }),
}, (table): PgTableExtraConfigValue[] => [
	uniqueIndex("uq_project_work_doc_jobs_active").on(table.spaceId, table.projectId).where(sql`status IN ('queued','running')`),
	index("ix_project_work_doc_jobs_project").on(table.spaceId, table.projectId, table.createdAt),
	uniqueIndex("uq_project_work_doc_jobs_run").on(table.spaceId, table.runId).where(sql`run_id IS NOT NULL`),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "project_work_doc_jobs_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.backfillId], foreignColumns: [projectWorkDocBackfills.id], name: "project_work_doc_jobs_backfill_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.requestedByUserId], foreignColumns: [users.id], name: "project_work_doc_jobs_requested_by_fkey" }).onDelete("cascade"),
	check("ck_project_work_doc_jobs_kind", sql`kind IN ('consolidate','backfill')`),
	check("ck_project_work_doc_jobs_status", sql`status IN ('queued','running','succeeded','failed','cancelled')`),
	check("ck_project_work_doc_jobs_trigger", sql`trigger IN ('key_change','manual','backfill','follow_up','upkeep')`),
]);
