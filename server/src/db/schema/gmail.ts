import { pgTable, index, unique, uniqueIndex, check, foreignKey, primaryKey, varchar, integer, boolean, jsonb, text, timestamp, type PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { users } from "./auth.js";
import { spaces } from "./spaces.js";
import { credentials } from "./providers.js";
import { projects } from "./projects.js";
import { messages, sessions } from "./sessions.js";
import { agents } from "./agents.js";
import { runs } from "./runs.js";
import { proposals } from "./proposals.js";

/**
 * A person's private Gmail connection (`.agent/modules/sources.md`, "Personal
 * Gmail connections"). Not a SourceConnection: no visibility column, no
 * catalog connector, owner-only service. One row per owner + Space + Google
 * account (`google_subject` = OIDC `sub`); reconnecting the same account
 * reuses the row, another account is another row. An `active` row always has
 * its `gmail_oauth` credential and every other status has none.
 */
export const gmailConnections = pgTable("gmail_connections", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	googleSubject: varchar("google_subject", { length: 255 }).notNull(),
	mailboxEmail: varchar("mailbox_email", { length: 320 }).notNull(),
	credentialId: varchar("credential_id", { length: 36 }),
	status: varchar({ length: 32 }).notNull(),
	generation: integer().notNull(),
	grantedScopes: jsonb("granted_scopes").notNull(),
	lastErrorClass: varchar("last_error_class", { length: 32 }),
	connectedAt: timestamp("connected_at", { withTimezone: true, mode: 'string' }).notNull(),
	disconnectedAt: timestamp("disconnected_at", { withTimezone: true, mode: 'string' }),
	/**
	 * The owner's opt-in that their own private Project conversations may offer
	 * an Agent the on-demand mail read (ADR 0032/0033). Off by default; reads
	 * still need the owner's standing consent for each Project, and turning it
	 * off ends every such consent.
	 */
	agentReadEnabled: boolean("agent_read_enabled").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_connections_owner_space").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast()),
	unique("uq_gmail_connections_owner_subject").on(table.spaceId, table.ownerUserId, table.googleSubject),
	index("ix_gmail_connections_credential").on(table.credentialId),
	unique("uq_gmail_connections_id_space_owner").on(table.id, table.spaceId, table.ownerUserId),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "gmail_connections_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "gmail_connections_owner_user_id_fkey" }).onDelete("cascade"),
	// No ON DELETE action: a writer clears the link (and the status) before deleting the credential.
	foreignKey({ columns: [table.credentialId], foreignColumns: [credentials.id], name: "gmail_connections_credential_id_fkey" }),
	check("ck_gmail_connections_status", sql`status IN ('active', 'reauth_required', 'disconnected')`),
	check("ck_gmail_connections_credential_status", sql`(status = 'active') = (credential_id IS NOT NULL)`),
	check("ck_gmail_connections_generation", sql`generation >= 1`),
	check("ck_gmail_connections_scopes", sql`jsonb_typeof(granted_scopes) = 'array'`),
	check("ck_gmail_connections_error_class", sql`last_error_class IS NULL OR last_error_class IN ('transient', 'invalid_grant', 'scope', 'uncertain', 'configuration')`),
	check("ck_gmail_connections_subject", sql`google_subject ~ '^[!-~]{1,255}$'`),
]);

/**
 * One OAuth authorization attempt: single-use, expiring, bound to the person
 * and Space that started it. Only the SHA-256 of `state` is stored; the PKCE
 * verifier is derived from the state with a server key and never stored, and
 * the authorization code is never persisted.
 *
 * `reconnect_generation` binds a reconnect to the target's generation at start.
 * Installation locks the (consumed) attempt row and requires it still exists:
 * a disconnect deletes the owner's attempts in that Space, and a successful
 * install deletes the owner's other attempts there, so an older or paused
 * callback can never reinstall a credential.
 */
export const gmailOauthAttempts = pgTable("gmail_oauth_attempts", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	stateSha256: varchar("state_sha256", { length: 64 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	userId: varchar("user_id", { length: 36 }).notNull(),
	reconnectConnectionId: varchar("reconnect_connection_id", { length: 36 }),
	reconnectGeneration: integer("reconnect_generation"),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	consumedAt: timestamp("consumed_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_gmail_oauth_attempts_state").on(table.stateSha256),
	index("ix_gmail_oauth_attempts_user_expires").using("btree", table.userId.asc().nullsLast(), table.expiresAt.asc().nullsLast()),
	index("ix_gmail_oauth_attempts_expires").using("btree", table.expiresAt.asc().nullsLast()),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "gmail_oauth_attempts_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.userId], foreignColumns: [users.id], name: "gmail_oauth_attempts_user_id_fkey" }).onDelete("cascade"),
	// A forgotten connection's pending reconnect cannot complete.
	foreignKey({ columns: [table.reconnectConnectionId], foreignColumns: [gmailConnections.id], name: "gmail_oauth_attempts_reconnect_connection_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_oauth_attempts_state_sha256", sql`state_sha256 ~ '^[0-9a-f]{64}$'`),
	check("ck_gmail_oauth_attempts_reconnect_generation", sql`(reconnect_connection_id IS NULL) = (reconnect_generation IS NULL)`),
]);

/**
 * The owner's selection of one Gmail thread for one Project: a reference only
 * (no subject, snippet, address or body), visible to its owner alone even in a
 * shared Project. Google ids are scoped by connection (one Google account), never
 * deduplicated across connections. `read_after`/`read_before` bound which of the
 * thread's messages a read returns (null = unbounded side).
 */
export const gmailProjectThreadSelections = pgTable("gmail_project_thread_selections", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	googleThreadId: varchar("google_thread_id", { length: 64 }).notNull(),
	readAfter: timestamp("read_after", { withTimezone: true, mode: 'string' }),
	readBefore: timestamp("read_before", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	unique("uq_gmail_thread_selections_connection_project_thread").on(table.gmailConnectionId, table.projectId, table.googleThreadId),
	index("ix_gmail_thread_selections_owner_project").using("btree", table.ownerUserId.asc().nullsLast(), table.projectId.asc().nullsLast()),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_thread_selections_connection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "gmail_thread_selections_project_fkey" }).onDelete("cascade"),
	check("ck_gmail_thread_selections_thread_id", sql`google_thread_id ~ '^[0-9a-f]{1,64}$'`),
	check("ck_gmail_thread_selections_window", sql`read_after IS NULL OR read_before IS NULL OR read_after < read_before`),
]);

/**
 * Owner-read audit of released Gmail content (search results or a thread page).
 * Not `content_access_logs` (B11 records only cross-person reads; its CHECK
 * forbids viewer = owner). Ids, counts and flags only: never query text,
 * headers, snippets or bodies. One row commits before any content is serialized.
 */
export const gmailReadAuditEvents = pgTable("gmail_read_audit_events", {
  backfillSelection: jsonb("backfill_selection"),
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	actorUserId: varchar("actor_user_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }),
	projectId: varchar("project_id", { length: 36 }),
	selectionId: varchar("selection_id", { length: 36 }),
	operation: varchar({ length: 32 }).notNull(),
	googleThreadId: varchar("google_thread_id", { length: 64 }),
	itemCount: integer("item_count").notNull(),
	truncated: boolean().notNull(),
	requestId: varchar("request_id", { length: 128 }).notNull(),
	/** An Agent read on the owner's behalf (ADR 0032): the Run and Agent that read; null for the owner's own read. */
	runId: varchar("run_id", { length: 36 }),
	agentId: varchar("agent_id", { length: 36 }),
	/** A member's read under the owner's delegation (ADR 0035 §4): the delegation it ran under; the actor is that member. */
	delegationId: varchar("delegation_id", { length: 36 }),
	accessedAt: timestamp("accessed_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_read_audit_owner_accessed").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast(), table.accessedAt.asc().nullsLast()),
	index("ix_gmail_read_audit_accessed").using("btree", table.accessedAt.asc().nullsLast()),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "gmail_read_audit_events_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "gmail_read_audit_events_owner_user_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.gmailConnectionId], foreignColumns: [gmailConnections.id], name: "gmail_read_audit_events_connection_id_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.projectId], foreignColumns: [projects.id], name: "gmail_read_audit_events_project_id_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.selectionId], foreignColumns: [gmailProjectThreadSelections.id], name: "gmail_read_audit_events_selection_id_fkey" }).onDelete("set null"),
	// The owner is the actor of their own reads (an Agent reads on the owner's behalf, recorded with its Run, ADR 0032);
	// a delegated read's actor is the member the owner delegated to, and it names that delegation (ADR 0035 §4).
	check("ck_gmail_read_audit_actor_owner", sql`(operation = 'delegated_read' OR actor_user_id = owner_user_id) AND (operation = 'delegated_read') = (delegation_id IS NOT NULL)`),
	check("ck_gmail_read_audit_operation", sql`operation IN ('thread_search', 'thread_read', 'agent_read', 'digest_read', 'delegated_read')`),
	check("ck_gmail_read_audit_agent_run", sql`(operation IN ('agent_read', 'digest_read', 'delegated_read')) = (run_id IS NOT NULL) AND (run_id IS NULL) = (agent_id IS NULL)`),
	check("ck_gmail_read_audit_item_count", sql`item_count >= 0`),
	check("ck_gmail_read_audit_thread_id", sql`google_thread_id IS NULL OR google_thread_id ~ '^[0-9a-f]{1,64}$'`),
]);

/**
 * Gmail V2 new-mail monitoring: the owner's private rule. Matched by the
 * server against new mail's headers in memory; no subject, sender or text is
 * stored. `project_id` is an optional *context* label (SET NULL when the
 * Project goes away), never an audience: no Project member but the owner can
 * see it. Created only by the owner accepting a `gmail_monitor_create`
 * proposal; `active_since` is that acceptance time — older mail never matches.
 * `retired`: ended once by the pre-upgrade retirement (ADR 0039 §4); kept so its
 * match ledger and Inbox history stay, never matched, listed, reused or resumed.
 */
export const gmailMonitorRules = pgTable("gmail_monitor_rules", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }),
	purpose: varchar({ length: 280 }).notNull(),
	criteria: jsonb().notNull(),
	status: varchar({ length: 16 }).notNull(),
	activeSince: timestamp("active_since", { withTimezone: true, mode: 'string' }).notNull(),
	proposalId: varchar("proposal_id", { length: 36 }),
	matchCount: integer("match_count").notNull(),
	lastMatchedAt: timestamp("last_matched_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_monitor_rules_owner_space").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast()),
	index("ix_gmail_monitor_rules_connection_status").using("btree", table.gmailConnectionId.asc().nullsLast(), table.status.asc().nullsLast()),
	unique("uq_gmail_monitor_rules_proposal").on(table.proposalId),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_monitor_rules_connection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId], foreignColumns: [projects.id], name: "gmail_monitor_rules_project_id_fkey" }).onDelete("set null"),
	check("ck_gmail_monitor_rules_status", sql`status IN ('active', 'paused', 'retired')`),
	check("ck_gmail_monitor_rules_criteria", sql`jsonb_typeof(criteria) = 'object'`),
	check("ck_gmail_monitor_rules_match_count", sql`match_count >= 0`),
	check("ck_gmail_monitor_rules_purpose", sql`length(btrim(purpose)) > 0`),
]);

/**
 * The one persisted Gmail history cursor per connection, shared by push and
 * scheduled checks. `history_id` only moves forward (numeric compare under the
 * lease). `baseline` means no cursor yet (first enable: the current mailbox
 * position is taken and only mail since the monitor was accepted is checked);
 * `recovering` means Google expired the cursor and a bounded `after:` scan
 * from `recovery_after` runs before history resumes. The lease serializes
 * syncs; `sync_requested_at` is a push or follow-up waiting for the next one.
 */
export const gmailMailboxSyncStates = pgTable("gmail_mailbox_sync_states", {
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	historyId: varchar("history_id", { length: 32 }),
	state: varchar({ length: 16 }).notNull(),
	recoveryAfter: timestamp("recovery_after", { withTimezone: true, mode: 'string' }),
	recoveryPartial: boolean("recovery_partial").notNull(),
	leaseId: varchar("lease_id", { length: 36 }),
	leaseUntil: timestamp("lease_until", { withTimezone: true, mode: 'string' }),
	syncRequestedAt: timestamp("sync_requested_at", { withTimezone: true, mode: 'string' }),
	nextPollAt: timestamp("next_poll_at", { withTimezone: true, mode: 'string' }).notNull(),
	lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: 'string' }),
	lastSuccessAt: timestamp("last_success_at", { withTimezone: true, mode: 'string' }),
	failureCount: integer("failure_count").notNull(),
	lastErrorCode: varchar("last_error_code", { length: 64 }),
	watchExpiresAt: timestamp("watch_expires_at", { withTimezone: true, mode: 'string' }),
	watchCheckedAt: timestamp("watch_checked_at", { withTimezone: true, mode: 'string' }),
	lastPushAt: timestamp("last_push_at", { withTimezone: true, mode: 'string' }),
	/** Google's publish time of that push: only compared with other publish times and Gmail receipt times, never with this server's clock. */
	lastPushPublishedAt: timestamp("last_push_published_at", { withTimezone: true, mode: 'string' }),
	/** In-record progress: a history record holding more new mail than one sync reads. The cursor stays before it until it is done. */
	recordHistoryId: varchar("record_history_id", { length: 32 }),
	recordOffset: integer("record_offset").default(0).notNull(),
	/** Durable retry floor after a failure: neither a push, a monitor change nor the schedule starts a sync before it. */
	retryNotBefore: timestamp("retry_not_before", { withTimezone: true, mode: 'string' }),
	/** Why the floor above holds without a failure: the day's request quota, or a wait Google asked for. NULL: neither. */
	quotaHold: varchar("quota_hold", { length: 16 }),
	/**
	 * A dated scan (`baseline`, `recovering`) the quota or the time budget stopped: the mailbox position read before it
	 * began, and the ids of its one page still to read. The cursor takes that position only once none is left.
	 */
	scanHistoryId: varchar("scan_history_id", { length: 32 }),
	scanMessageIds: jsonb("scan_message_ids"),
	/** `users.watch` renewal, recorded apart from the sync result. */
	watchErrorCode: varchar("watch_error_code", { length: 64 }),
	watchRetryAt: timestamp("watch_retry_at", { withTimezone: true, mode: 'string' }),
	watchFailureCount: integer("watch_failure_count").default(0).notNull(),
	/**
	 * Since when a successful watch (or new mail a scheduled check found first) has gone without any push: Google
	 * notifies at once after every `users.watch`, so silence means the delivery path does not work. NULL once a push arrives.
	 */
	pushUnconfirmedSince: timestamp("push_unconfirmed_since", { withTimezone: true, mode: 'string' }),
	/** When this mailbox's monitoring last (re)started: an older `last_success_at` is not a missed check. */
	monitoringSince: timestamp("monitoring_since", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_mailbox_sync_due").using("btree", table.nextPollAt.asc().nullsLast()),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_mailbox_sync_states_connection_fkey" }).onDelete("cascade"),
	check("ck_gmail_mailbox_sync_state", sql`state IN ('baseline', 'ok', 'recovering')`),
	check("ck_gmail_mailbox_sync_history_id", sql`history_id IS NULL OR history_id ~ '^[0-9]{1,20}$'`),
	check("ck_gmail_mailbox_sync_cursor", sql`state = 'baseline' OR history_id IS NOT NULL`),
	check("ck_gmail_mailbox_sync_recovery", sql`(state = 'recovering') = (recovery_after IS NOT NULL)`),
	check("ck_gmail_mailbox_sync_lease", sql`(lease_id IS NULL) = (lease_until IS NULL)`),
	check("ck_gmail_mailbox_sync_failures", sql`failure_count >= 0`),
	check("ck_gmail_mailbox_sync_error_code", sql`last_error_code IS NULL OR last_error_code ~ '^gmail_[a-z_]{1,58}$'`),
	check("ck_gmail_mailbox_sync_record", sql`(record_history_id IS NULL AND record_offset = 0) OR (record_history_id ~ '^[0-9]{1,20}$' AND record_offset > 0)`),
	check("ck_gmail_mailbox_sync_quota_hold", sql`quota_hold IS NULL OR quota_hold IN ('day', 'cooldown')`),
	check("ck_gmail_mailbox_sync_scan", sql`(scan_history_id IS NULL AND scan_message_ids IS NULL) OR (state <> 'ok' AND scan_history_id ~ '^[0-9]{1,20}$' AND jsonb_typeof(scan_message_ids) = 'array')`),
	check("ck_gmail_mailbox_sync_watch_error_code", sql`watch_error_code IS NULL OR watch_error_code ~ '^gmail_[a-z_]{1,58}$'`),
	check("ck_gmail_mailbox_sync_watch_failures", sql`watch_failure_count >= 0`),
]);

/**
 * Persisted dedup of reminders: one row per (monitor, Gmail message) the
 * monitor matched. Ids only. A replayed push, an overlapping recovery scan or
 * a retried sync inserts nothing new, so each message reminds at most once per
 * monitor. Pruned after the retention window (older than any overlap).
 */
export const gmailMonitorMatches = pgTable("gmail_monitor_matches", {
	ruleId: varchar("rule_id", { length: 36 }).notNull(),
	googleMessageId: varchar("google_message_id", { length: 64 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	matchedAt: timestamp("matched_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.ruleId, table.googleMessageId], name: "gmail_monitor_matches_pkey" }),
	index("ix_gmail_monitor_matches_owner_matched").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast(), table.matchedAt.asc().nullsLast()),
	index("ix_gmail_monitor_matches_matched").using("btree", table.matchedAt.asc().nullsLast()),
	foreignKey({ columns: [table.ruleId], foreignColumns: [gmailMonitorRules.id], name: "gmail_monitor_matches_rule_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_monitor_matches_message_id", sql`google_message_id ~ '^[0-9a-f]{1,64}$'`),
]);

/**
 * ADR 0033 phase B: the owner's scheduled private Gmail digest. Created only
 * by the owner accepting a `gmail_digest_create` proposal in their private
 * Project conversation (`session_id`, where every digest is delivered). Its
 * authority is the owner's `plugin_data_grants` row (`grant_id`, purpose
 * `daily_digest`/`rule_digest`, bound to the Project, connection and its
 * generation): when that consent ends — revoke, opt-out, disconnect,
 * reconnect, re-authorization, leaving the Project, account disable — the
 * digest stops. `covered_until` is where the next daily window starts (the
 * end of the last delivered one) or since when rule matches count; it moves
 * only when a delivery succeeds, so a failure never skips mail.
 */
export const gmailDigests = pgTable("gmail_digests", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	sessionId: varchar("session_id", { length: 36 }).notNull(),
	agentId: varchar("agent_id", { length: 36 }).notNull(),
	grantId: varchar("grant_id", { length: 36 }),
	proposalId: varchar("proposal_id", { length: 36 }).notNull(),
	kind: varchar({ length: 16 }).notNull(),
	localTime: varchar("local_time", { length: 5 }),
	timeZone: varchar("time_zone", { length: 64 }),
	status: varchar({ length: 16 }).notNull(),
	coveredUntil: timestamp("covered_until", { withTimezone: true, mode: 'string' }).notNull(),
	nextRunAt: timestamp("next_run_at", { withTimezone: true, mode: 'string' }),
	retryNotBefore: timestamp("retry_not_before", { withTimezone: true, mode: 'string' }),
	failureCount: integer("failure_count").default(0).notNull(),
	lastErrorCode: varchar("last_error_code", { length: 64 }),
	lastDeliveredAt: timestamp("last_delivered_at", { withTimezone: true, mode: 'string' }),
	endedAt: timestamp("ended_at", { withTimezone: true, mode: 'string' }),
	/** Application updates (ADR 0034): the external facts the owner allowed, as confirmed on the card. */
	effects: jsonb("effects"),
	/**
	 * The Agent's runtime, model and session configuration the card froze: required for application updates
	 * (ADR 0034) and for every digest confirmed since ADR 0035 §3 (a summary waits for a new card without one).
	 */
	runtimeBinding: jsonb("runtime_binding"),
	/** Same-consent application recovery requested by the owner on a new card. Cleared with the mail ledger writes. */
	mailRecoveryAfter: timestamp("mail_recovery_after", { withTimezone: true, mode: 'string' }),
	mailRecoveryPartial: boolean("mail_recovery_partial").default(false).notNull(),
	/** Ids of that recovery's one listed page still to read, while the quota stops its scan part-way. Meaningless without `mail_recovery_after`. */
	mailRecoveryMessageIds: jsonb("mail_recovery_message_ids"),
	/**
	 * Application updates enabled from a Room or the Project mainline (ADR 0035 §1): that shared conversation,
	 * where only structured results on applications shared with the Project are posted. The automation itself
	 * runs in `session_id`, the owner's private execution conversation. Null when enabled in a private one.
	 */
	noticeSessionId: varchar("notice_session_id", { length: 36 }),
	/**
	 * Application updates checking for missed mail once a day (`local_time` in `time_zone`) instead of with the mailbox's
	 * frequent checks: the next daily slot (null while paused, ended or checked frequently), the end of the window the last
	 * finished catch-up covered (where the next one starts), the end of the one in progress (its start is
	 * `mail_recovery_after`), and what the last one did. Times and a count only.
	 */
	catchUpNextAt: timestamp("catch_up_next_at", { withTimezone: true, mode: 'string' }),
	catchUpCheckedUntil: timestamp("catch_up_checked_until", { withTimezone: true, mode: 'string' }),
	catchUpStartedAt: timestamp("catch_up_started_at", { withTimezone: true, mode: 'string' }),
	catchUpLastAt: timestamp("catch_up_last_at", { withTimezone: true, mode: 'string' }),
	catchUpLastFound: integer("catch_up_last_found").default(0).notNull(),
	catchUpPartial: boolean("catch_up_partial").default(false).notNull(),
	/**
	 * Application updates checking for missed mail on any recurring time rule (a `ScheduleSpec`: an interval, several times a
	 * day, chosen weekdays or month days, cron lists) instead of one daily `local_time`, which is then null. Only an owner
	 * card writes it, as the daily time (ADR 0034 §1a).
	 */
	catchUpSchedule: jsonb("catch_up_schedule"),
	/**
	 * A daily summary delivered on any recurring time rule (a `ScheduleSpec`: an interval, several times a day, chosen
	 * weekdays or month days, cron lists) instead of one daily `local_time`, which is then null; `time_zone` is the rule's
	 * zone. Each delivery still covers the mail since the previous one, so slots neither repeat nor skip mail.
	 */
	deliverySchedule: jsonb("delivery_schedule"),
	/**
	 * A daily summary's owner asked for one delivery now (schedule control): it covers the mail since the previous delivery
	 * up to its start, leaves `next_run_at` where it is and is cleared when any delivery starts.
	 */
	runRequestedAt: timestamp("run_requested_at", { withTimezone: true, mode: 'string' }),
	/**
	 * Moves with every accepted card that sets the missed-mail schedule (schedule-only or full). A card freezes it when drafted
	 * and is refused once it moved, so a card drafted against an earlier schedule is never applied, even after the same
	 * time is set again (A → B → A).
	 */
	scheduleRevision: integer("schedule_revision").default(0).notNull(),
	/**
	 * The ended digest this one was set up to replace (ADR 0039 §3): a card naming an ended rule that still owes its
	 * owner a step creates a new digest and records it here. Only this link — never another independent digest of the
	 * same kind — makes the ended one "replaced" (`gmailDigestReplacedSql`).
	 */
	rebuiltFromDigestId: varchar("rebuilt_from_digest_id", { length: 36 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_digests_catch_up_due").using("btree", table.catchUpNextAt.asc().nullsLast()).where(sql`catch_up_next_at IS NOT NULL`),
	index("ix_gmail_digests_owner_space").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast()),
	index("ix_gmail_digests_due").using("btree", table.status.asc().nullsLast(), table.nextRunAt.asc().nullsLast()),
	// One card writes at most one digest of each kind: a combined card (`gmail_setup`, ADR 0035 §2) writes several kinds.
	unique("uq_gmail_digests_proposal_kind").on(table.proposalId, table.kind),
	// ADR 0039 §3: a mailbox and Project may hold several independent digests of one kind, also identical ones; each has
	// its own id, schedule, state and consent (`plugin_data_grants.subject_id`). Nothing makes one of them "the" digest.
	index("ix_gmail_digests_connection_project_kind").using("btree", table.gmailConnectionId.asc().nullsLast(), table.projectId.asc().nullsLast(), table.kind.asc().nullsLast()).where(sql`status <> 'ended'`),
	foreignKey({ columns: [table.rebuiltFromDigestId], foreignColumns: [table.id], name: "gmail_digests_rebuilt_from_digest_id_fkey" }).onDelete("set null"),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_digests_connection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "gmail_digests_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.sessionId, table.spaceId], foreignColumns: [sessions.id, sessions.spaceId], name: "gmail_digests_session_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.agentId], foreignColumns: [agents.id], name: "gmail_digests_agent_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.noticeSessionId], foreignColumns: [sessions.id], name: "gmail_digests_notice_session_id_fkey" }).onDelete("set null"),
	check("ck_gmail_digests_kind", sql`kind IN ('daily', 'rule', 'application')`),
	check("ck_gmail_digests_application", sql`(kind = 'application') = (effects IS NOT NULL) AND (kind <> 'application' OR runtime_binding IS NOT NULL) AND (kind = 'application' OR notice_session_id IS NULL)`),
	check("ck_gmail_digests_effects", sql`effects IS NULL OR (jsonb_typeof(effects) = 'array' AND jsonb_array_length(effects) BETWEEN 1 AND 8)`),
	check("ck_gmail_digests_status", sql`status IN ('active', 'paused', 'ended')`),
	check("ck_gmail_digests_ended", sql`(status = 'ended') = (ended_at IS NOT NULL)`),
	// A daily summary's delivery time; an application automation's optional daily catch-up time (null: frequent checks).
	check("ck_gmail_digests_local_time", sql`(kind = 'daily' AND time_zone IS NOT NULL AND ((local_time IS NOT NULL AND delivery_schedule IS NULL AND local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') OR (local_time IS NULL AND jsonb_typeof(delivery_schedule) = 'object'))) OR (kind = 'rule' AND local_time IS NULL AND time_zone IS NULL) OR (kind = 'application' AND (local_time IS NULL) = (time_zone IS NULL) AND (local_time IS NULL OR local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'))`),
	check("ck_gmail_digests_catch_up", sql`(catch_up_next_at IS NULL AND catch_up_started_at IS NULL) OR (kind = 'application' AND (local_time IS NOT NULL OR catch_up_schedule IS NOT NULL))`),
	check("ck_gmail_digests_catch_up_schedule", sql`catch_up_schedule IS NULL OR (kind = 'application' AND local_time IS NULL AND time_zone IS NULL AND jsonb_typeof(catch_up_schedule) = 'object')`),
	check("ck_gmail_digests_delivery_schedule", sql`(delivery_schedule IS NULL AND run_requested_at IS NULL) OR kind = 'daily'`),
	check("ck_gmail_digests_catch_up_found", sql`catch_up_last_found >= 0`),
	check("ck_gmail_digests_schedule_revision", sql`schedule_revision >= 0`),
	check("ck_gmail_digests_failures", sql`failure_count >= 0`),
	check("ck_gmail_digests_error_code", sql`last_error_code IS NULL OR last_error_code ~ '^gmail_[a-z_]{1,58}$'`),
]);

/**
 * One monitoring problem of one mailbox (`subject_id` = the connection) or one application automation (the digest),
 * as the health pass observes it (`gmailMonitoringAlerts.ts`): since when, whether its owner was told, and since when
 * it has been well again. Codes and times only. It debounces, deduplicates and rate-limits the owner's notice.
 */
export const gmailMonitoringIncidents = pgTable("gmail_monitoring_incidents", {
	subjectId: varchar("subject_id", { length: 36 }).primaryKey().notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	digestId: varchar("digest_id", { length: 36 }),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	/** The problem last observed, since when, and whether the latest pass still saw it. */
	code: varchar({ length: 64 }).notNull(),
	problemOpen: boolean("problem_open").notNull(),
	firstSeenAt: timestamp("first_seen_at", { withTimezone: true, mode: 'string' }).notNull(),
	/** The problem the owner's one notice is about, NULL before any. It says "problem" while `alerted_at` is set, otherwise "works again". */
	noticeCode: varchar("notice_code", { length: 64 }),
	/** Since when that notice says there is a problem; NULL while it is only observed, and again after recovery. */
	alertedAt: timestamp("alerted_at", { withTimezone: true, mode: 'string' }),
	/** The problem last announced (brought back unread) and when: the same one is not announced again within the repeat window. */
	alertedCode: varchar("alerted_code", { length: 64 }),
	lastAlertAt: timestamp("last_alert_at", { withTimezone: true, mode: 'string' }),
	/** Since when the announced problem has not been observed; a recovery is announced only after the hold-off. */
	healthySince: timestamp("healthy_since", { withTimezone: true, mode: 'string' }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_monitoring_incidents_connection").using("btree", table.gmailConnectionId.asc().nullsLast()),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_monitoring_incidents_connection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.digestId], foreignColumns: [gmailDigests.id], name: "gmail_monitoring_incidents_digest_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_monitoring_incidents_code", sql`code ~ '^gmail_[a-z_]{1,58}$'`),
	check("ck_gmail_monitoring_incidents_notice", sql`alerted_at IS NULL OR notice_code IS NOT NULL`),
	check("ck_gmail_monitoring_incidents_alerted", sql`(alerted_code IS NULL) = (last_alert_at IS NULL) AND (alerted_at IS NULL OR last_alert_at IS NOT NULL)`),
	check("ck_gmail_monitoring_incidents_subject", sql`subject_id = COALESCE(digest_id, gmail_connection_id)`),
]);

/**
 * The owner's durable fault history of one Gmail connection (`gmailConnectionFaults.ts`): what failed when Rainver used
 * its Google authorization, its fixed class and code, what it stopped, and how and when it ended. Unlike the alert row
 * above, a row outlives recovery: a later success, a reconnect, a restart or an update closes it and never deletes it.
 * One open row per class (`uq_gmail_connection_faults_open`) counts repeats instead of adding rows; closed rows are kept
 * to a bounded number and age. No token, address, Google answer or message text. Forgetting the connection, deleting the
 * person or the Space deletes it.
 */
export const gmailConnectionFaults = pgTable("gmail_connection_faults", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	/** `authorization_revoked` (Google refused the grant), `scope_changed`, `configuration_unavailable` (this instance's OAuth client or key), `transient`. */
	faultClass: varchar("fault_class", { length: 32 }).notNull(),
	/** The fixed code of its last occurrence. */
	code: varchar({ length: 64 }).notNull(),
	/** Where it was seen: refreshing the access token, or the mailbox check before any Google request. */
	source: varchar({ length: 16 }).notNull(),
	firstAt: timestamp("first_at", { withTimezone: true, mode: 'string' }).notNull(),
	lastAt: timestamp("last_at", { withTimezone: true, mode: 'string' }).notNull(),
	occurrences: integer().default(1).notNull(),
	/** Counts only, measured when it happened: what it stopped or ended. */
	impact: jsonb().default({}).notNull(),
	/** How it ended: `automatic` (a later attempt succeeded by itself), `reconnected` (the owner signed in again), `disconnected`. */
	resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: 'string' }),
	resolution: varchar({ length: 16 }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_connection_faults_connection").using("btree", table.gmailConnectionId.asc().nullsLast(), table.firstAt.desc().nullsFirst()),
	uniqueIndex("uq_gmail_connection_faults_open").on(table.gmailConnectionId, table.faultClass).where(sql`resolved_at IS NULL`),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_connection_faults_connection_fkey" }).onDelete("cascade"),
	check("ck_gmail_connection_faults_class", sql`fault_class IN ('authorization_revoked', 'scope_changed', 'configuration_unavailable', 'transient')`),
	check("ck_gmail_connection_faults_code", sql`code ~ '^gmail_[a-z_]{1,58}$'`),
	check("ck_gmail_connection_faults_source", sql`source IN ('token_refresh', 'mailbox_check')`),
	check("ck_gmail_connection_faults_occurrences", sql`occurrences >= 1`),
	check("ck_gmail_connection_faults_impact", sql`jsonb_typeof(impact) = 'object'`),
	check("ck_gmail_connection_faults_times", sql`last_at >= first_at AND (resolved_at IS NULL OR resolved_at >= first_at)`),
	check("ck_gmail_connection_faults_resolution", sql`(resolved_at IS NULL) = (resolution IS NULL) AND (resolution IS NULL OR resolution IN ('automatic', 'reconnected', 'disconnected'))`),
]);

/**
 * One delivery attempt of a digest: the window (daily) or the frozen matched
 * message ids (rule) its Run reads, and how it ended. Ids and counts only.
 * At most one runs per digest; a failed one is retried with the same window.
 */
export const gmailDigestDeliveries = pgTable("gmail_digest_deliveries", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	digestId: varchar("digest_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	windowStart: timestamp("window_start", { withTimezone: true, mode: 'string' }).notNull(),
	windowEnd: timestamp("window_end", { withTimezone: true, mode: 'string' }).notNull(),
	gapBefore: boolean("gap_before").notNull(),
	messageIds: jsonb("message_ids"),
	runId: varchar("run_id", { length: 36 }),
	status: varchar({ length: 16 }).notNull(),
	messageCount: integer("message_count").default(0).notNull(),
	/** A released read reached the end of the window (or of the frozen ids): nothing of it was left unread. */
	readComplete: boolean("read_complete").default(false).notNull(),
	errorCode: varchar("error_code", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: 'string' }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_digest_deliveries_digest").using("btree", table.digestId.asc().nullsLast(), table.createdAt.asc().nullsLast()),
	index("ix_gmail_digest_deliveries_run").using("btree", table.runId.asc().nullsLast()),
	uniqueIndex("uq_gmail_digest_deliveries_running").on(table.digestId).where(sql`status = 'running'`),
	foreignKey({ columns: [table.digestId], foreignColumns: [gmailDigests.id], name: "gmail_digest_deliveries_digest_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.runId], foreignColumns: [runs.id], name: "gmail_digest_deliveries_run_id_fkey" }).onDelete("set null"),
	check("ck_gmail_digest_deliveries_status", sql`status IN ('running', 'delivered', 'failed')`),
	check("ck_gmail_digest_deliveries_window", sql`window_start <= window_end`),
	check("ck_gmail_digest_deliveries_ids", sql`message_ids IS NULL OR jsonb_typeof(message_ids) = 'array'`),
	check("ck_gmail_digest_deliveries_finished", sql`(status = 'running') = (finished_at IS NULL)`),
	check("ck_gmail_digest_deliveries_count", sql`message_count >= 0`),
	check("ck_gmail_digest_deliveries_error_code", sql`error_code IS NULL OR error_code ~ '^gmail_[a-z_]{1,58}$'`),
]);

/** Rule digests: each matched message is delivered once per digest. Ids only; pruned with the match ledger. */
export const gmailDigestItems = pgTable("gmail_digest_items", {
	digestId: varchar("digest_id", { length: 36 }).notNull(),
	googleMessageId: varchar("google_message_id", { length: 64 }).notNull(),
	deliveredAt: timestamp("delivered_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.digestId, table.googleMessageId], name: "gmail_digest_items_pkey" }),
	index("ix_gmail_digest_items_delivered").using("btree", table.deliveredAt.asc().nullsLast()),
	foreignKey({ columns: [table.digestId], foreignColumns: [gmailDigests.id], name: "gmail_digest_items_digest_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_digest_items_message_id", sql`google_message_id ~ '^[0-9a-f]{1,64}$'`),
]);

/**
 * Application updates (ADR 0034): every new inbox message the sync recorded for an active
 * automation since it was confirmed or resumed (`received_at` is Gmail's `internalDate`), and
 * what became of it. `pending` waits for a delivery (`attempts` counts failed ones; three make it
 * `failed`, so one message cannot stop the others); `done` was read by a complete delivery;
 * `review` was kept for the owner by the Agent (`reason`, at most five candidate application
 * ids). Ids, times and fixed codes only; pruned after 30 days.
 */
export const gmailDigestMailItems = pgTable("gmail_digest_mail_items", {
  backfillSent: boolean("backfill_sent").default(false).notNull(),
  processingResults: jsonb("processing_results").default({}).notNull(),
	digestId: varchar("digest_id", { length: 36 }).notNull(),
	googleMessageId: varchar("google_message_id", { length: 64 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	receivedAt: timestamp("received_at", { withTimezone: true, mode: 'string' }).notNull(),
	recordedAt: timestamp("recorded_at", { withTimezone: true, mode: 'string' }).notNull(),
	status: varchar({ length: 16 }).notNull(),
	reason: varchar({ length: 32 }),
	candidateApplicationIds: jsonb("candidate_application_ids").default([]).notNull(),
	attempts: integer().default(0).notNull(),
	lastDeliveryId: varchar("last_delivery_id", { length: 36 }),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	primaryKey({ columns: [table.digestId, table.googleMessageId], name: "gmail_digest_mail_items_pkey" }),
	index("ix_gmail_digest_mail_items_pending").using("btree", table.digestId.asc().nullsLast(), table.status.asc().nullsLast(), table.receivedAt.asc().nullsLast()),
	index("ix_gmail_digest_mail_items_updated").using("btree", table.updatedAt.asc().nullsLast()),
	foreignKey({ columns: [table.digestId], foreignColumns: [gmailDigests.id], name: "gmail_digest_mail_items_digest_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_digest_mail_items_message_id", sql`google_message_id ~ '^[0-9a-f]{1,64}$'`),
	check("ck_gmail_digest_mail_items_status", sql`status IN ('pending', 'done', 'review', 'failed')`),
	check("ck_gmail_digest_mail_items_reason", sql`reason IS NULL OR reason IN ('ambiguous_application', 'no_matching_application', 'unclear_fact', 'conflict', 'read_failed', 'not_eligible')`),
	check("ck_gmail_digest_mail_items_candidates", sql`jsonb_typeof(candidate_application_ids) = 'array' AND jsonb_array_length(candidate_application_ids) <= 5`),
	check("ck_gmail_digest_mail_items_attempts", sql`attempts >= 0`),
]);

/**
 * Application updates enabled from a shared conversation (ADR 0035 §1): one structured result an automation Run
 * recorded on an application shared with the Project (`project_shared`), kept until a successful delivery's notice
 * posts it in the automation's shared conversation (`posted_at`, `posted_delivery_id`). A result whose delivery
 * failed after the fact was committed waits for the next successful delivery; one fact is kept once per automation
 * (`uq_gmail_application_shared_results_fact`), so a retry neither loses nor repeats it. Application ids, the
 * application's own label, the effect and the values before and after — never subject, sender or text. Results on
 * applications only the owner can see are never written here, and one whose application is no longer shared or
 * no longer exists when its notice is composed — or that was recorded for another destination or card of the
 * automation — is deleted unposted. Pruned with the automation's settled messages.
 */
export const gmailApplicationSharedResults = pgTable("gmail_application_shared_results", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	digestId: varchar("digest_id", { length: 36 }).notNull(),
	deliveryId: varchar("delivery_id", { length: 36 }).notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	googleMessageId: varchar("google_message_id", { length: 64 }).notNull(),
	applicationId: varchar("application_id", { length: 64 }).notNull(),
	applicationLabel: varchar("application_label", { length: 600 }).notNull(),
	effect: varchar({ length: 32 }).notNull(),
	// Legacy rows lack a committed fact ID and did not retain the deadline kind.
	factId: varchar("fact_id", { length: 36 }),
	deadlineKind: varchar("deadline_kind", { length: 32 }),
	beforeValue: varchar("before_value", { length: 64 }),
	afterValue: varchar("after_value", { length: 64 }),
	recordedAt: timestamp("recorded_at", { withTimezone: true, mode: 'string' }).notNull(),
	postedAt: timestamp("posted_at", { withTimezone: true, mode: 'string' }),
	postedDeliveryId: varchar("posted_delivery_id", { length: 36 }),
	/**
	 * The destination and rule version the result was recorded under: the automation's shared conversation and its
	 * accepted card (`proposal_id`) then. Only a notice to that same conversation under that same card posts it; once
	 * the automation is re-carded (another Room, the mainline, other facts) it is deleted unposted, never carried over.
	 * Null only on rows posted before migration 0028.
	 */
	noticeSessionId: varchar("notice_session_id", { length: 36 }),
	ruleVersion: varchar("rule_version", { length: 36 }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_application_shared_results_delivery").using("btree", table.deliveryId.asc().nullsLast(), table.recordedAt.asc().nullsLast()),
	index("ix_gmail_application_shared_results_recorded").using("btree", table.recordedAt.asc().nullsLast()),
	index("ix_gmail_application_shared_results_unposted").using("btree", table.digestId.asc().nullsLast(), table.recordedAt.asc().nullsLast()).where(sql`posted_at IS NULL`),
	unique("uq_gmail_application_shared_results_fact").on(table.digestId, table.factId),
	foreignKey({ columns: [table.digestId], foreignColumns: [gmailDigests.id], name: "gmail_application_shared_results_digest_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.deliveryId], foreignColumns: [gmailDigestDeliveries.id], name: "gmail_application_shared_results_delivery_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_application_shared_results_message_id", sql`google_message_id ~ '^[0-9a-f]{1,64}$'`),
	check("ck_gmail_application_shared_results_posted", sql`(posted_at IS NULL) = (posted_delivery_id IS NULL)`),
	check("ck_gmail_application_shared_results_bound", sql`posted_at IS NOT NULL OR (notice_session_id IS NOT NULL AND rule_version IS NOT NULL)`),
]);

/**
 * A member's standing read-only access to the owner's mail in one Project (ADR 0035 §4), given by the owner on
 * their own card: one mailbox at its generation, one Project, one member, and the Gmail search scope every read
 * is confined to. The member reads in their own turns of that Project's conversations; each Gmail send and each
 * release rechecks it. It ends (`revoked`) when the owner revokes it, when either person leaves the Project or
 * is disabled, and with every ending of the connection's consents (opt-out, disconnect, reconnect,
 * re-authorization, forget). Nothing revives it. Counts and times only; never query text of a read.
 */
export const gmailReadDelegations = pgTable("gmail_read_delegations", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	connectionGeneration: integer("connection_generation").notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	granteeUserId: varchar("grantee_user_id", { length: 36 }),
	/**
	 * A Project-wide grant's audience (ADR 0039 §2): the people who read the Project when the owner granted it, or
	 * NULL when the owner explicitly included current and future members. Joining a Project never widens it.
	 */
	memberUserIds: varchar("member_user_ids", { length: 36 }).array(),
	queryScope: varchar("query_scope", { length: 200 }),
	// A Project-wide grant can also come directly from the owner's Connector settings.
	proposalId: varchar("proposal_id", { length: 36 }),
	status: varchar({ length: 16 }).notNull(),
	endReason: varchar("end_reason", { length: 64 }),
	revokedByUserId: varchar("revoked_by_user_id", { length: 36 }),
	revokedAt: timestamp("revoked_at", { withTimezone: true, mode: 'string' }),
	lastUsedAt: timestamp("last_used_at", { withTimezone: true, mode: 'string' }),
	readCount: integer("read_count").default(0).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_read_delegations_grantee").using("btree", table.spaceId.asc().nullsLast(), table.granteeUserId.asc().nullsLast(), table.projectId.asc().nullsLast()),
	index("ix_gmail_read_delegations_owner").using("btree", table.spaceId.asc().nullsLast(), table.ownerUserId.asc().nullsLast()),
	uniqueIndex("uq_gmail_read_delegations_project_live").on(table.gmailConnectionId, table.projectId).where(sql`status = 'active' AND grantee_user_id IS NULL`),
	unique("uq_gmail_read_delegations_proposal").on(table.proposalId),
	uniqueIndex("uq_gmail_read_delegations_live").on(table.gmailConnectionId, table.projectId, table.granteeUserId).where(sql`status = 'active'`),
	foreignKey({ columns: [table.gmailConnectionId, table.spaceId, table.ownerUserId], foreignColumns: [gmailConnections.id, gmailConnections.spaceId, gmailConnections.ownerUserId], name: "gmail_read_delegations_connection_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "gmail_read_delegations_project_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.granteeUserId], foreignColumns: [users.id], name: "gmail_read_delegations_grantee_user_id_fkey" }).onDelete("cascade"),
	check("ck_gmail_read_delegations_status", sql`status IN ('active', 'revoked')`),
	check("ck_gmail_read_delegations_revoked", sql`(status = 'revoked') = (revoked_at IS NOT NULL)`),
	check("ck_gmail_read_delegations_grantee", sql`grantee_user_id <> owner_user_id`),
	check("ck_gmail_read_delegations_scope", sql`(grantee_user_id IS NULL AND query_scope IS NULL) OR (grantee_user_id IS NOT NULL AND query_scope IS NOT NULL AND length(btrim(query_scope)) > 0)`),
	check("ck_gmail_read_delegations_source", sql`${table.proposalId} IS NOT NULL OR ${table.granteeUserId} IS NULL`),
	check("ck_gmail_read_delegations_end_reason", sql`end_reason IS NULL OR end_reason ~ '^gmail_[a-z_]{1,58}$'`),
	check("ck_gmail_read_delegations_count", sql`read_count >= 0`),
	check("ck_gmail_read_delegations_members", sql`member_user_ids IS NULL OR grantee_user_id IS NULL`),
]);

/**
 * One owner-only Gmail check asked for in a shared conversation of a Project
 * (a Room or the Project mainline; ADR 0033 §6). It is the server-side,
 * one-time execution context of that request: bound to the person's original
 * message (its author is the owner), the conversation it was asked in, the
 * Project, one mailbox at its generation and the owner-only card
 * (`proposal_id`) shown on the shared Run's reply. It runs at most one
 * Session-less, owner-only Run (`run_id`, set once), whose CLI profile and cwd
 * are that Run's own (`container_kind = 'run'`), never the conversation's.
 * The Run's answer is delivered here, readable only by the owner while they
 * can still read the original message; the shared conversation, its Runs and
 * its other readers never receive it.
 *
 * `gmail_connection_id` is a snapshot like a consent's: forgetting the
 * connection keeps the history and the check never admits again.
 */
export const gmailPrivateChecks = pgTable("gmail_private_checks", {
	id: varchar({ length: 36 }).primaryKey().notNull(),
	spaceId: varchar("space_id", { length: 36 }).notNull(),
	ownerUserId: varchar("owner_user_id", { length: 36 }).notNull(),
	projectId: varchar("project_id", { length: 36 }).notNull(),
	gmailConnectionId: varchar("gmail_connection_id", { length: 36 }).notNull(),
	connectionGeneration: integer("connection_generation").notNull(),
	sourceSessionId: varchar("source_session_id", { length: 36 }).notNull(),
	sourceMessageId: varchar("source_message_id", { length: 36 }).notNull(),
	sourceRunId: varchar("source_run_id", { length: 36 }).notNull(),
	agentId: varchar("agent_id", { length: 36 }).notNull(),
	proposalId: varchar("proposal_id", { length: 36 }).notNull(),
	grantId: varchar("grant_id", { length: 36 }),
	runId: varchar("run_id", { length: 36 }),
	status: varchar({ length: 24 }).notNull(),
	resultText: text("result_text"),
	errorCode: varchar("error_code", { length: 64 }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).notNull(),
	startedAt: timestamp("started_at", { withTimezone: true, mode: 'string' }),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: 'string' }),
}, (table): PgTableExtraConfigValue[] => [
	index("ix_gmail_private_checks_owner_space").using("btree", table.ownerUserId.asc().nullsLast(), table.spaceId.asc().nullsLast()),
	index("ix_gmail_private_checks_running").using("btree", table.status.asc().nullsLast()).where(sql`status = 'running'`),
	unique("uq_gmail_private_checks_proposal").on(table.proposalId),
	// One check per shared turn: a replay of the tool returns it.
	unique("uq_gmail_private_checks_source_run").on(table.sourceRunId),
	// Its one Run, set once.
	unique("uq_gmail_private_checks_run").on(table.runId),
	foreignKey({ columns: [table.spaceId], foreignColumns: [spaces.id], name: "gmail_private_checks_space_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.ownerUserId], foreignColumns: [users.id], name: "gmail_private_checks_owner_user_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.projectId, table.spaceId], foreignColumns: [projects.id, projects.spaceId], name: "gmail_private_checks_project_fkey" }).onDelete("cascade"),
	// The original message goes, and the answer with it.
	foreignKey({ columns: [table.sourceMessageId, table.spaceId, table.sourceSessionId], foreignColumns: [messages.id, messages.spaceId, messages.sessionId], name: "gmail_private_checks_message_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.proposalId], foreignColumns: [proposals.id], name: "gmail_private_checks_proposal_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.agentId], foreignColumns: [agents.id], name: "gmail_private_checks_agent_id_fkey" }).onDelete("cascade"),
	foreignKey({ columns: [table.runId], foreignColumns: [runs.id], name: "gmail_private_checks_run_id_fkey" }).onDelete("set null"),
	check("ck_gmail_private_checks_status", sql`status IN ('awaiting_consent', 'running', 'delivered', 'failed', 'declined')`),
	check("ck_gmail_private_checks_result", sql`(status = 'delivered') = (result_text IS NOT NULL)`),
	check("ck_gmail_private_checks_started", sql`run_id IS NULL OR started_at IS NOT NULL`),
	check("ck_gmail_private_checks_finished", sql`(status IN ('delivered', 'failed', 'declined')) = (finished_at IS NOT NULL)`),
	check("ck_gmail_private_checks_generation", sql`connection_generation >= 1`),
	check("ck_gmail_private_checks_error_code", sql`error_code IS NULL OR error_code ~ '^gmail_[a-z_]{1,58}$'`),
]);
