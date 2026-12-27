-- rainver:maintenance
ALTER TABLE "gmail_digests" ADD COLUMN "ownership" varchar(16) DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "created_by_user_id" varchar(36);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "updated_by_user_id" varchar(36);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "waiting_on" varchar(64);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_ownership" CHECK (ownership IN ('personal', 'project') AND (ownership = 'personal' OR kind = 'application'));--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_waiting_on" CHECK (waiting_on IS NULL OR (ownership = 'project' AND waiting_on ~ '^gmail_[a-z_]{1,58}$'));--> statement-breakpoint
-- ADR 0040 §1: an application rule set up on a member's Project offer is the Project's. Its creator is the person its
-- first use row named (audit only); every other rule stays its mailbox owner's.
UPDATE "gmail_digests" d SET "ownership"='project',
  "created_by_user_id"=(SELECT u.responsible_user_id FROM project_resource_grant_uses u
    WHERE u.space_id=d.space_id AND u.subject_kind='gmail_digest' AND u.subject_id=d.id ORDER BY u.created_at,u.id LIMIT 1)
WHERE d.kind='application' AND EXISTS (SELECT 1 FROM project_resource_grant_uses u
  WHERE u.space_id=d.space_id AND u.subject_kind='gmail_digest' AND u.subject_id=d.id);--> statement-breakpoint
UPDATE "gmail_digests" SET "created_by_user_id"="owner_user_id" WHERE "created_by_user_id" IS NULL;


RESET search_path;

ALTER TABLE "gmail_digests" DROP CONSTRAINT "ck_gmail_digests_delivery_schedule";--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_delivery_schedule" CHECK ((delivery_schedule IS NULL AND (run_requested_at IS NULL OR kind = 'application')) OR kind = 'daily');

RESET search_path;

ALTER TABLE "gmail_digests" ALTER COLUMN "gmail_connection_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_connection" CHECK (gmail_connection_id IS NOT NULL OR (ownership = 'project' AND status = 'ended'));

RESET search_path;

CREATE TABLE "work_failure_states" (
	"space_id" varchar(36) NOT NULL,
	"category" varchar(64) NOT NULL,
	"item_id" varchar(320) NOT NULL,
	"code" varchar(128) NOT NULL,
	"first_failed_at" timestamp with time zone NOT NULL,
	"last_failed_at" timestamp with time zone NOT NULL,
	"escalated_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "work_run_records" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"category" varchar(64) NOT NULL,
	"item_id" varchar(320) NOT NULL,
	"config_version" varchar(128) NOT NULL,
	"trigger_source" varchar(32) NOT NULL,
	"stage" varchar(32) NOT NULL,
	"outcome" varchar(32),
	"failure_code" varchar(128),
	"run_key" varchar(200) NOT NULL,
	"run_id" varchar(36),
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ck_work_run_records_trigger" CHECK ("work_run_records"."trigger_source" IN ('scheduled','manual','push','catch_up','event')),
	CONSTRAINT "ck_work_run_records_stage" CHECK ("work_run_records"."stage" IN ('started','finished')),
	CONSTRAINT "ck_work_run_records_outcome" CHECK ("work_run_records"."outcome" IS NULL OR "work_run_records"."outcome" IN ('wrote','no_match','failed','unverified')),
	CONSTRAINT "ck_work_run_records_finished" CHECK (("work_run_records"."stage" = 'finished') = ("work_run_records"."outcome" IS NOT NULL AND "work_run_records"."finished_at" IS NOT NULL)),
	CONSTRAINT "ck_work_run_records_failure" CHECK (("work_run_records"."outcome" = 'failed') = ("work_run_records"."failure_code" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "work_failure_states" ADD CONSTRAINT "work_failure_states_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_run_records" ADD CONSTRAINT "work_run_records_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_failure_states_item" ON "work_failure_states" USING btree ("space_id","category","item_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_work_run_records_run" ON "work_run_records" USING btree ("space_id","category","item_id","run_key");--> statement-breakpoint
CREATE INDEX "ix_work_run_records_item" ON "work_run_records" USING btree ("space_id","category","item_id","started_at");

RESET search_path;

ALTER TABLE "gmail_digest_mail_items" ADD COLUMN "found_by" varchar(16);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_trigger" varchar(16);--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "sync_requested_by" varchar(16);--> statement-breakpoint
ALTER TABLE "gmail_digest_mail_items" ADD CONSTRAINT "ck_gmail_digest_mail_items_found_by" CHECK (found_by IS NULL OR found_by IN ('push', 'scheduled', 'event', 'catch_up', 'manual'));--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_catch_up_trigger" CHECK (catch_up_trigger IS NULL OR catch_up_trigger IN ('manual', 'catch_up'));

RESET search_path;

-- rainver:maintenance
-- The retired manual Gmail thread selections and their owner thread reader are gone: nothing writes or reads
-- gmail_project_thread_selections or the audit's selection_id, and no reader records thread_search/thread_read.
-- The previous release still reads both, so this applies only through the offline maintenance upgrade.
ALTER TABLE "gmail_read_audit_events" DROP CONSTRAINT "gmail_read_audit_events_selection_id_fkey";--> statement-breakpoint
ALTER TABLE "gmail_project_thread_selections" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "gmail_project_thread_selections";--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" DROP COLUMN "selection_id";--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" DROP CONSTRAINT "ck_gmail_read_audit_operation";--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" ADD CONSTRAINT "ck_gmail_read_audit_operation" CHECK (operation IN ('agent_read', 'digest_read', 'delegated_read'));


RESET search_path;

-- rainver:maintenance
-- The withdrawn private Gmail check cards, the one-time upgrade retirement ledger and the audit's never-written
-- google_thread_id are gone, and no monitor is retired any more. The previous release still reads
-- gmail_private_checks (conversation purge) and google_thread_id (owner read audit), so this applies only through
-- the offline maintenance upgrade.
ALTER TABLE "gmail_private_checks" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "upgrade_retirement_runs" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "gmail_private_checks" CASCADE;--> statement-breakpoint
DROP TABLE "upgrade_retirement_runs" CASCADE;--> statement-breakpoint
ALTER TABLE "gmail_monitor_rules" DROP CONSTRAINT "ck_gmail_monitor_rules_status";--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" DROP CONSTRAINT "ck_gmail_read_audit_thread_id";--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" DROP COLUMN "google_thread_id";--> statement-breakpoint
ALTER TABLE "gmail_monitor_rules" ADD CONSTRAINT "ck_gmail_monitor_rules_status" CHECK (status IN ('active', 'paused'));


RESET search_path;

CREATE TABLE "project_work_doc_documents" (
	"space_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"slot_code" varchar(8) NOT NULL,
	"group_number" integer,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"structure_version" varchar(32) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_work_doc_documents_pkey" PRIMARY KEY("space_id","note_id"),
	CONSTRAINT "ck_project_work_doc_documents_status" CHECK (status IN ('active','deprecated')),
	CONSTRAINT "ck_project_work_doc_documents_group" CHECK (group_number IS NULL OR group_number BETWEEN 1 AND 8)
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_entries" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"kind" varchar(24) NOT NULL,
	"summary" text NOT NULL,
	"detail" text,
	"topic" varchar(80),
	"source_kind" varchar(16) NOT NULL,
	"source_session_id" varchar(36),
	"source_run_id" varchar(36),
	"source_message_id" varchar(36),
	"source_entry_id" varchar(36),
	"source_occurred_at" timestamp with time zone NOT NULL,
	"audience" varchar(16) NOT NULL,
	"owner_user_id" varchar(36),
	"captured_by_run_id" varchar(36),
	"captured_by_agent_id" varchar(36),
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"job_id" varchar(36),
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"review_reason" varchar(32),
	"suggestion_json" jsonb,
	"applied_note_id" varchar(36),
	"applied_version" integer,
	"dedupe_key" varchar(64) NOT NULL,
	"decided_by_user_id" varchar(36),
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_project_work_doc_entries_kind" CHECK (kind IN ('decision','rationale','rejected','open_question','continuation','research','design','conclusion','rule','material','process','insight','lesson')),
	CONSTRAINT "ck_project_work_doc_entries_status" CHECK (status IN ('pending','claimed','applied','needs_review','discarded')),
	CONSTRAINT "ck_project_work_doc_entries_audience" CHECK (audience IN ('project','private')),
	CONSTRAINT "ck_project_work_doc_entries_private_owner" CHECK (audience <> 'private' OR owner_user_id IS NOT NULL),
	CONSTRAINT "ck_project_work_doc_entries_source_kind" CHECK (source_kind IN ('conversation','backfill','shared')),
	CONSTRAINT "ck_project_work_doc_entries_claim" CHECK ((status = 'claimed') = (job_id IS NOT NULL)),
	CONSTRAINT "ck_project_work_doc_entries_private_unapplied" CHECK (audience = 'project' OR applied_note_id IS NULL)
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_jobs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"status" varchar(16) NOT NULL,
	"run_id" varchar(36),
	"requested_by_user_id" varchar(36) NOT NULL,
	"trigger" varchar(16) NOT NULL,
	"entry_count" integer DEFAULT 0 NOT NULL,
	"range_from" timestamp with time zone,
	"range_to" timestamp with time zone,
	"truncated_at" timestamp with time zone,
	"result_json" jsonb,
	"error_code" varchar(64),
	"created_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ck_project_work_doc_jobs_kind" CHECK (kind IN ('consolidate','backfill')),
	CONSTRAINT "ck_project_work_doc_jobs_status" CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
	CONSTRAINT "ck_project_work_doc_jobs_trigger" CHECK (trigger IN ('key_change','manual','backfill','follow_up'))
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_settings" (
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"structure_version" varchar(32) NOT NULL,
	"method_release" varchar(32) NOT NULL,
	"history_boundary_at" timestamp with time zone NOT NULL,
	"folder_id" varchar(36),
	"consolidation_provider_id" varchar(36),
	"consolidation_model" varchar(200),
	"groups_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"initialized_at" timestamp with time zone,
	"revision" integer DEFAULT 1 NOT NULL,
	"updated_by_user_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_work_doc_settings_pkey" PRIMARY KEY("space_id","project_id"),
	CONSTRAINT "ck_project_work_doc_settings_groups_array" CHECK (jsonb_typeof(groups_json) = 'array'),
	CONSTRAINT "ck_project_work_doc_settings_revision" CHECK (revision >= 1)
);
--> statement-breakpoint
ALTER TABLE "note_revisions" DROP CONSTRAINT "ck_note_revisions_source";--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD CONSTRAINT "project_work_doc_documents_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD CONSTRAINT "project_work_doc_documents_note_fkey" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD CONSTRAINT "project_work_doc_entries_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD CONSTRAINT "project_work_doc_entries_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD CONSTRAINT "project_work_doc_jobs_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD CONSTRAINT "project_work_doc_jobs_requested_by_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD CONSTRAINT "project_work_doc_settings_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD CONSTRAINT "project_work_doc_settings_updated_by_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_documents_project" ON "project_work_doc_documents" USING btree ("space_id","project_id","slot_code");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_entries_dedupe" ON "project_work_doc_entries" USING btree ("space_id","project_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_entries_status" ON "project_work_doc_entries" USING btree ("space_id","project_id","status","created_at");--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_entries_job" ON "project_work_doc_entries" USING btree ("space_id","job_id") WHERE job_id IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_jobs_active" ON "project_work_doc_jobs" USING btree ("space_id","project_id") WHERE status IN ('queued','running');--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_jobs_project" ON "project_work_doc_jobs" USING btree ("space_id","project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_jobs_run" ON "project_work_doc_jobs" USING btree ("space_id","run_id") WHERE run_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "note_revisions" ADD CONSTRAINT "ck_note_revisions_source" CHECK (source IN ('user_edit','ai_monitoring','ai_adhoc','ai_work_docs','seed','rollback'));--> statement-breakpoint
-- Every Project that exists now starts with work documents on, processing only
-- what happens from here on; earlier conversations need an explicit backfill.
-- Projects created later get their row lazily, with the boundary at creation.
INSERT INTO "project_work_doc_settings" ("space_id","project_id","enabled","structure_version","method_release","history_boundary_at","groups_json","revision","created_at","updated_at")
SELECT p."space_id", p."id", true, 'wd-structure-1', 'wd-method-1.0.0', now(), '[]'::jsonb, 1, now(), now()
  FROM "projects" p
ON CONFLICT DO NOTHING;


RESET search_path;

DROP INDEX "uq_project_work_doc_entries_dedupe";--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD COLUMN "system_blocks_json" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_entries_dedupe" ON "project_work_doc_entries" USING btree ("space_id","project_id","dedupe_key");--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD CONSTRAINT "ck_project_work_doc_documents_system_blocks" CHECK (jsonb_typeof(system_blocks_json) = 'object');

RESET search_path;

ALTER TABLE "project_work_doc_settings" ADD COLUMN "executor" varchar(8) DEFAULT 'api' NOT NULL;--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "executor_agent_id" varchar(36);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "executor_profile_id" varchar(36);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD CONSTRAINT "ck_project_work_doc_settings_executor" CHECK ((executor = 'api' AND executor_agent_id IS NULL AND executor_profile_id IS NULL) OR (executor = 'agent' AND executor_agent_id IS NOT NULL AND executor_profile_id IS NOT NULL));

RESET search_path;

ALTER TABLE "project_work_doc_settings" ADD COLUMN "executor_model" varchar(256);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "executor_model_binding" varchar(64);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD CONSTRAINT "ck_project_work_doc_settings_executor_model" CHECK ((executor_model IS NULL AND executor_model_binding IS NULL) OR (executor = 'agent' AND executor_model IS NOT NULL AND executor_model_binding IS NOT NULL));

RESET search_path;

ALTER TABLE "host_command_intents" DROP CONSTRAINT "ck_host_command_kind";--> statement-breakpoint
ALTER TABLE "host_command_intents" ADD CONSTRAINT "ck_host_command_kind" CHECK (kind IN ('workspace_register','runtime_install','runtime_uninstall','runtime_own_update','runtime_managed_update','runtime_rollback','runtime_usage_refresh','ordinary_tool_install','ordinary_tool_register','ordinary_tool_remove','ordinary_account_logout','agent_host_state_reset','ambient_sync','runtime_account'));

RESET search_path;

ALTER TABLE "project_work_doc_documents" DROP CONSTRAINT "ck_project_work_doc_documents_group";--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD COLUMN "retry_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD CONSTRAINT "ck_project_work_doc_documents_group" CHECK (group_number IS NULL OR (group_number BETWEEN 1 AND 99 AND group_number <> 9));

RESET search_path;

CREATE TABLE "project_work_doc_backfills" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"requested_by_user_id" varchar(36) NOT NULL,
	"scope" varchar(16) NOT NULL,
	"range_from" timestamp with time zone NOT NULL,
	"range_to" timestamp with time zone NOT NULL,
	"status" varchar(16) NOT NULL,
	"reason" varchar(64),
	"error_code" varchar(64),
	"route_hash" varchar(64) NOT NULL,
	"credential_hash" varchar(64) NOT NULL,
	"cursor_at" timestamp with time zone,
	"cursor_message_id" varchar(36),
	"cursor_offset" integer,
	"cursor_hash" varchar(64),
	"messages_total" integer DEFAULT 0 NOT NULL,
	"messages_done" integer DEFAULT 0 NOT NULL,
	"chars_left" integer DEFAULT 0 NOT NULL,
	"batches_done" integer DEFAULT 0 NOT NULL,
	"entries_found" integer DEFAULT 0 NOT NULL,
	"skipped_sessions_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"root_run_id" varchar(36),
	"current_job_id" varchar(36),
	"failures" integer DEFAULT 0 NOT NULL,
	"checks" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"finished_at" timestamp with time zone,
	CONSTRAINT "ck_project_work_doc_backfills_scope" CHECK (scope IN ('project','own')),
	CONSTRAINT "ck_project_work_doc_backfills_status" CHECK (status IN ('active','waiting','stopped','completed','cancelled')),
	CONSTRAINT "ck_project_work_doc_backfills_range" CHECK (range_from < range_to),
	CONSTRAINT "ck_project_work_doc_backfills_cursor" CHECK ((cursor_at IS NULL) = (cursor_message_id IS NULL) AND (cursor_offset IS NULL OR (cursor_offset > 0 AND cursor_hash IS NOT NULL AND cursor_at IS NOT NULL)))
);
--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD COLUMN "backfill_id" varchar(36);--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD COLUMN "route_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD COLUMN "credential_hash" varchar(64);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "recovery_json" jsonb;--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "automation_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_work_doc_backfills" ADD CONSTRAINT "project_work_doc_backfills_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_backfills" ADD CONSTRAINT "project_work_doc_backfills_requested_by_fkey" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_backfills_open" ON "project_work_doc_backfills" USING btree ("space_id","project_id","requested_by_user_id") WHERE status IN ('active','waiting');--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_backfills_project" ON "project_work_doc_backfills" USING btree ("space_id","project_id","created_at");--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD CONSTRAINT "project_work_doc_jobs_backfill_fkey" FOREIGN KEY ("backfill_id") REFERENCES "public"."project_work_doc_backfills"("id") ON DELETE set null ON UPDATE no action;

RESET search_path;

ALTER TABLE "session_conversation_backends" ADD COLUMN "clone_config_json" jsonb;

RESET search_path;

-- Content-free notices on 0018's channel, delivered by PostgreSQL only after commit and once per transaction.
-- `session_id` names a Room conversation whose own messages, queue, discussion or title moved. Who may read a
-- conversation moves its Project instead, without the id: whoever lost it must not be told of it. `user_id` names a
-- person who may have lost a Space. Only routing keys are read, never content.
CREATE FUNCTION rainver_conversation_live_changed() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  space_key text; project_key text; session_key text; conversation text;
BEGIN
  IF TG_ARGV[0]='member' THEN
    PERFORM pg_notify('rainver_project_live',json_build_object('space_id',OLD.space_id,'user_id',OLD.user_id)::text);
    RETURN NULL;
  ELSIF TG_ARGV[0] IN ('content','audience') THEN
    IF TG_OP='DELETE' THEN session_key := OLD.session_id; ELSE session_key := NEW.session_id; END IF;
    SELECT space_id,project_id INTO space_key,project_key FROM sessions WHERE id=session_key AND room_id IS NOT NULL;
    IF TG_ARGV[0]='content' THEN conversation := session_key; END IF;
  ELSIF TG_ARGV[0]='roster' THEN
    IF TG_OP='DELETE' THEN SELECT space_id,project_id INTO space_key,project_key FROM rooms WHERE id=OLD.room_id;
    ELSE SELECT space_id,project_id INTO space_key,project_key FROM rooms WHERE id=NEW.room_id; END IF;
  ELSE
    -- A Room, or a Room conversation itself.
    space_key := OLD.space_id; project_key := OLD.project_id;
    IF TG_ARGV[0]='conversation' AND TG_OP='UPDATE' THEN
      IF (OLD.status,OLD.deleted_at,OLD.room_id,OLD.project_id) IS NOT DISTINCT FROM (NEW.status,NEW.deleted_at,NEW.room_id,NEW.project_id) THEN
        conversation := NEW.id;
      ELSIF NEW.project_id IS DISTINCT FROM OLD.project_id AND NEW.project_id IS NOT NULL THEN
        PERFORM pg_notify('rainver_project_live',json_build_object('space_id',NEW.space_id,'project_id',NEW.project_id)::text);
      END IF;
    END IF;
  END IF;
  IF project_key IS NOT NULL THEN
    PERFORM pg_notify('rainver_project_live',json_strip_nulls(json_build_object('space_id',space_key,'project_id',project_key,'session_id',conversation))::text);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER conversation_live_messages AFTER INSERT OR UPDATE OR DELETE ON messages FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('content');
--> statement-breakpoint
CREATE TRIGGER conversation_live_queue AFTER INSERT OR UPDATE OR DELETE ON room_queued_messages FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('content');
--> statement-breakpoint
CREATE TRIGGER conversation_live_discussions AFTER INSERT OR UPDATE OR DELETE ON room_discussions FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('content');
--> statement-breakpoint
-- A queued Run held for quota or its turn keeps its status. Streamed output never passes the first condition.
CREATE TRIGGER conversation_live_waits AFTER UPDATE OF output_json ON runs FOR EACH ROW
  WHEN (NEW.status='queued' AND NEW.session_id IS NOT NULL
    AND (OLD.output_json->'waiting_for_quota',OLD.output_json->'waiting_for_turn')
      IS DISTINCT FROM (NEW.output_json->'waiting_for_quota',NEW.output_json->'waiting_for_turn'))
  EXECUTE FUNCTION rainver_conversation_live_changed('content');
--> statement-breakpoint
CREATE TRIGGER conversation_live_sessions AFTER UPDATE OF title,metadata_json,head_message_id,status,deleted_at,room_id,project_id OR DELETE ON sessions
  FOR EACH ROW WHEN (OLD.room_id IS NOT NULL) EXECUTE FUNCTION rainver_conversation_live_changed('conversation');
--> statement-breakpoint
CREATE TRIGGER conversation_live_rooms AFTER UPDATE OF status ON rooms FOR EACH ROW
  WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION rainver_conversation_live_changed('room');
--> statement-breakpoint
CREATE TRIGGER conversation_live_roster AFTER INSERT OR UPDATE OF user_id,status OR DELETE ON room_user_members FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('roster');
--> statement-breakpoint
CREATE TRIGGER conversation_live_audiences AFTER INSERT OR DELETE ON room_conversation_audiences FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('audience');
--> statement-breakpoint
CREATE TRIGGER conversation_live_audience_members AFTER INSERT OR UPDATE OR DELETE ON room_conversation_audience_members FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('audience');
--> statement-breakpoint
CREATE TRIGGER conversation_live_memberships AFTER UPDATE OF user_id,space_id,status OR DELETE ON space_memberships FOR EACH ROW EXECUTE FUNCTION rainver_conversation_live_changed('member');


RESET search_path;

-- Hand-written, as Drizzle knows no functions: whether a Note's body holds a link, a pointer or a block reference.
-- The index below and the graph's query (`NOTE_HAS_REFERENCES_SQL`) both call it, so this is the one place that says so.
-- COST is what makes the planner use the index: it does not see that the argument is a whole body, read from TOAST.
CREATE FUNCTION rainver_note_has_references(content_json jsonb) RETURNS boolean
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE COST 10000 AS $$
BEGIN
  RETURN content_json @? '$.**.marks[*] ? (@.type == "link")'
    OR content_json @? '$.** ? (@.type == "notePointer" || @.type == "noteBlockReference")';
END $$;
--> statement-breakpoint
CREATE INDEX "ix_notes_with_references" ON "notes" USING btree ("space_id","object_id") WHERE rainver_note_has_references(content_json);


RESET search_path;

CREATE TABLE "file_blob_locations" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"blob_id" varchar(36) NOT NULL,
	"backend" varchar(32) NOT NULL,
	"bucket" varchar(32) NOT NULL,
	"object_key" varchar(1024) NOT NULL,
	"state" varchar(16) NOT NULL,
	"checked_at" timestamp with time zone,
	"delete_after" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_file_blob_locations_object" UNIQUE("backend","bucket","object_key"),
	CONSTRAINT "ck_file_blob_locations_backend" CHECK (backend = 'server_local'),
	CONSTRAINT "ck_file_blob_locations_bucket" CHECK (bucket IN ('files', 'artifacts')),
	CONSTRAINT "ck_file_blob_locations_state" CHECK (state IN ('available', 'missing', 'damaged', 'deleting')),
	CONSTRAINT "ck_file_blob_locations_delete_after" CHECK ((state = 'deleting') = (delete_after IS NOT NULL)),
	CONSTRAINT "ck_file_blob_locations_key" CHECK (object_key <> '' AND object_key !~ '^/' AND object_key !~ '(^|/)\.\.(/|$)')
);
--> statement-breakpoint
CREATE TABLE "file_blobs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"sha256" varchar(64),
	"byte_size" bigint,
	"media_type" varchar(128),
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_file_blobs_id_space" UNIQUE("id","space_id"),
	CONSTRAINT "ck_file_blobs_sha256" CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "ck_file_blobs_byte_size" CHECK (byte_size IS NULL OR byte_size >= 0),
	CONSTRAINT "ck_file_blobs_verified" CHECK (verified_at IS NULL OR (sha256 IS NOT NULL AND byte_size IS NOT NULL AND media_type IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "file_derivatives" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"version_id" varchar(36) NOT NULL,
	"kind" varchar(32) NOT NULL,
	"spec" integer NOT NULL,
	"backend" varchar(32) NOT NULL,
	"bucket" varchar(32) NOT NULL,
	"object_key" varchar(1024),
	"media_type" varchar(128),
	"width" integer,
	"height" integer,
	"state" varchar(16) NOT NULL,
	"checked_at" timestamp with time zone,
	"delete_after" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_file_derivatives_version_kind_spec" UNIQUE("version_id","kind","spec"),
	CONSTRAINT "uq_file_derivatives_object" UNIQUE("backend","bucket","object_key"),
	CONSTRAINT "ck_file_derivatives_kind" CHECK (kind = 'pdf_cover'),
	CONSTRAINT "ck_file_derivatives_backend" CHECK (backend = 'server_local'),
	CONSTRAINT "ck_file_derivatives_bucket" CHECK (bucket = 'files'),
	CONSTRAINT "ck_file_derivatives_state" CHECK (state IN ('pending', 'ready', 'failed', 'deleting')),
	CONSTRAINT "ck_file_derivatives_delete_after" CHECK ((state = 'deleting') = (delete_after IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "file_ingests" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"user_id" varchar(36),
	"kind" varchar(16) NOT NULL,
	"file_name" varchar(512) NOT NULL,
	"declared_bytes" bigint,
	"reserved_bytes" bigint NOT NULL,
	"received_bytes" bigint NOT NULL,
	"object_key" varchar(1024),
	"state" varchar(16) NOT NULL,
	"sha256" varchar(64),
	"media_type" varchar(128),
	"failure_code" varchar(64),
	"intent_json" jsonb NOT NULL,
	"origin_uri" text,
	"origin_run_id" varchar(36),
	"writer_lease_id" varchar(36),
	"writer_lease_expires_at" timestamp with time zone,
	"version_id" varchar(36),
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_file_ingests_object_key" UNIQUE("object_key"),
	CONSTRAINT "ck_file_ingests_kind" CHECK (kind IN ('upload', 'link', 'copy', 'run_output')),
	CONSTRAINT "ck_file_ingests_state" CHECK (state IN ('receiving', 'verifying', 'received', 'committed', 'cancelled', 'failed', 'expired')),
	CONSTRAINT "ck_file_ingests_declared" CHECK (kind <> 'upload' OR declared_bytes IS NOT NULL),
	CONSTRAINT "ck_file_ingests_user" CHECK (kind = 'link' OR user_id IS NOT NULL),
	CONSTRAINT "ck_file_ingests_bytes" CHECK (received_bytes >= 0 AND reserved_bytes >= 0 AND (state NOT IN ('receiving', 'verifying', 'received') OR received_bytes <= reserved_bytes)),
	CONSTRAINT "ck_file_ingests_reservation" CHECK (state IN ('receiving', 'verifying', 'received') OR reserved_bytes = 0),
	CONSTRAINT "ck_file_ingests_sha256" CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "file_storage_accounts" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"quota_bytes" bigint,
	"updated_by_user_id" varchar(36),
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_file_storage_accounts_quota" CHECK (quota_bytes IS NULL OR quota_bytes >= 0)
);
--> statement-breakpoint
CREATE TABLE "file_uses" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"file_id" varchar(36) NOT NULL,
	"use_kind" varchar(32) NOT NULL,
	"source_item_id" varchar(36),
	"artifact_id" varchar(36),
	"first_ordinal" integer NOT NULL,
	"added_by_user_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by_user_id" varchar(36),
	CONSTRAINT "ck_file_uses_endpoint" CHECK ((use_kind = 'source_item' AND source_item_id IS NOT NULL AND artifact_id IS NULL) OR (use_kind = 'project_document' AND artifact_id IS NOT NULL AND source_item_id IS NULL)),
	CONSTRAINT "ck_file_uses_first_ordinal" CHECK (first_ordinal >= 1)
);
--> statement-breakpoint
CREATE TABLE "file_versions" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"file_id" varchar(36) NOT NULL,
	"ordinal" integer NOT NULL,
	"blob_id" varchar(36),
	"file_name" varchar(512) NOT NULL,
	"charged_user_id" varchar(36),
	"origin_kind" varchar(16) NOT NULL,
	"origin_uri" text,
	"origin_run_id" varchar(36),
	"origin_version_id" varchar(36),
	"created_by_user_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"purged_at" timestamp with time zone,
	CONSTRAINT "uq_file_versions_id_space" UNIQUE("id","space_id"),
	CONSTRAINT "uq_file_versions_ordinal" UNIQUE("file_id","ordinal"),
	CONSTRAINT "ck_file_versions_ordinal" CHECK (ordinal >= 1),
	CONSTRAINT "ck_file_versions_purged" CHECK ((blob_id IS NULL) = (purged_at IS NOT NULL)),
	CONSTRAINT "ck_file_versions_origin" CHECK (origin_kind IN ('upload', 'link', 'run_output', 'copy', 'existing'))
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"holder_user_id" varchar(36),
	"project_id" varchar(36),
	"created_by_user_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	"trashed_at" timestamp with time zone,
	"trashed_by_user_id" varchar(36),
	"purge_after" timestamp with time zone,
	"purged_at" timestamp with time zone,
	CONSTRAINT "uq_files_id_space" UNIQUE("id","space_id"),
	CONSTRAINT "ck_files_one_holder" CHECK ((holder_user_id IS NULL) <> (project_id IS NULL)),
	CONSTRAINT "ck_files_purge_after" CHECK ((purge_after IS NULL) = (trashed_at IS NULL)),
	CONSTRAINT "ck_files_purged" CHECK (purged_at IS NULL OR trashed_at IS NOT NULL)
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "file_version_id" varchar(36);--> statement-breakpoint
ALTER TABLE "file_blob_locations" ADD CONSTRAINT "file_blob_locations_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_blob_locations" ADD CONSTRAINT "file_blob_locations_blob_fkey" FOREIGN KEY ("blob_id","space_id") REFERENCES "public"."file_blobs"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_blobs" ADD CONSTRAINT "file_blobs_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_derivatives" ADD CONSTRAINT "file_derivatives_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_derivatives" ADD CONSTRAINT "file_derivatives_version_fkey" FOREIGN KEY ("version_id","space_id") REFERENCES "public"."file_versions"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_ingests" ADD CONSTRAINT "file_ingests_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_ingests" ADD CONSTRAINT "file_ingests_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_ingests" ADD CONSTRAINT "file_ingests_origin_run_fkey" FOREIGN KEY ("origin_run_id","space_id") REFERENCES "public"."runs"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_ingests" ADD CONSTRAINT "file_ingests_version_fkey" FOREIGN KEY ("version_id","space_id") REFERENCES "public"."file_versions"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_storage_accounts" ADD CONSTRAINT "file_storage_accounts_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_storage_accounts" ADD CONSTRAINT "file_storage_accounts_updated_by_fkey" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_file_fkey" FOREIGN KEY ("file_id","space_id") REFERENCES "public"."files"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_source_item_fkey" FOREIGN KEY ("source_item_id","space_id") REFERENCES "public"."source_items"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_artifact_fkey" FOREIGN KEY ("artifact_id","space_id") REFERENCES "public"."artifacts"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_added_by_fkey" FOREIGN KEY ("added_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_removed_by_fkey" FOREIGN KEY ("removed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_file_fkey" FOREIGN KEY ("file_id","space_id") REFERENCES "public"."files"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_blob_fkey" FOREIGN KEY ("blob_id","space_id") REFERENCES "public"."file_blobs"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_charged_fkey" FOREIGN KEY ("charged_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_origin_run_fkey" FOREIGN KEY ("origin_run_id","space_id") REFERENCES "public"."runs"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_origin_version_fkey" FOREIGN KEY ("origin_version_id","space_id") REFERENCES "public"."file_versions"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "file_versions" ADD CONSTRAINT "file_versions_created_by_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_holder_fkey" FOREIGN KEY ("holder_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_created_by_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_trashed_by_fkey" FOREIGN KEY ("trashed_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_file_blob_locations_blob" ON "file_blob_locations" USING btree ("blob_id","state");--> statement-breakpoint
CREATE INDEX "ix_file_blob_locations_check" ON "file_blob_locations" USING btree ("checked_at" NULLS FIRST) WHERE state <> 'deleting';--> statement-breakpoint
CREATE INDEX "ix_file_blob_locations_due" ON "file_blob_locations" USING btree ("delete_after") WHERE state = 'deleting';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_file_blobs_space_sha256" ON "file_blobs" USING btree ("space_id","sha256") WHERE verified_at IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_file_ingests_reserving" ON "file_ingests" USING btree ("user_id") WHERE reserved_bytes > 0;--> statement-breakpoint
CREATE INDEX "ix_file_ingests_expiry" ON "file_ingests" USING btree ("expires_at") WHERE state IN ('receiving', 'verifying', 'received');--> statement-breakpoint
CREATE INDEX "ix_file_ingests_leftover" ON "file_ingests" USING btree ("updated_at") WHERE object_key IS NOT NULL AND state IN ('committed', 'cancelled', 'failed', 'expired');--> statement-breakpoint
CREATE UNIQUE INDEX "uq_file_uses_active_source_item" ON "file_uses" USING btree ("source_item_id") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_file_uses_active_artifact" ON "file_uses" USING btree ("artifact_id") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_file_uses_active_file" ON "file_uses" USING btree ("file_id") WHERE removed_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_file_versions_blob" ON "file_versions" USING btree ("blob_id");--> statement-breakpoint
CREATE INDEX "ix_file_versions_charged" ON "file_versions" USING btree ("charged_user_id") WHERE purged_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_files_holder" ON "files" USING btree ("space_id","holder_user_id");--> statement-breakpoint
CREATE INDEX "ix_files_project" ON "files" USING btree ("space_id","project_id");--> statement-breakpoint
CREATE INDEX "ix_files_purge_due" ON "files" USING btree ("purge_after") WHERE trashed_at IS NOT NULL AND purged_at IS NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_file_version_fkey" FOREIGN KEY ("file_version_id","space_id") REFERENCES "public"."file_versions"("id","space_id") ON DELETE no action ON UPDATE no action;

RESET search_path;

ALTER TABLE "file_ingests" ADD COLUMN "bucket" varchar(32) DEFAULT 'files' NOT NULL;--> statement-breakpoint
ALTER TABLE "file_ingests" ADD CONSTRAINT "ck_file_ingests_bucket" CHECK (bucket IN ('files', 'artifacts'));--> statement-breakpoint
-- Joining an Artifact to its file, and clearing the old path later, change where a body is recorded and not the body, so
-- they leave `access_revision`. Another version, a file in place of an inline body, joining together with another path and
-- another path of an Artifact without a file are changes of the body.
DROP TRIGGER artifacts_access_revision ON public.artifacts;--> statement-breakpoint
CREATE TRIGGER artifacts_access_revision BEFORE UPDATE ON public.artifacts FOR EACH ROW
  WHEN (
    ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.run_id, OLD.content,
        OLD.metadata_json->'critique_limitations',
        CASE WHEN OLD.artifact_type='evidence_matrix' THEN OLD.metadata_json->'source_connection_ids' END)
      IS DISTINCT FROM
    ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.run_id, NEW.content,
        NEW.metadata_json->'critique_limitations',
        CASE WHEN NEW.artifact_type='evidence_matrix' THEN NEW.metadata_json->'source_connection_ids' END)
    OR (OLD.file_version_id IS NOT NULL AND NEW.file_version_id IS DISTINCT FROM OLD.file_version_id)
    OR (OLD.file_version_id IS NULL AND NEW.file_version_id IS NOT NULL
        AND (OLD.storage_path IS NULL OR NEW.storage_path IS DISTINCT FROM OLD.storage_path))
    OR (NEW.file_version_id IS NULL AND NEW.storage_path IS DISTINCT FROM OLD.storage_path))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
-- One run of the registration (`modules/files/registration.ts`), the same text: at most 200 objects, so that this transaction
-- stays short. The new build joins the rest in further runs before it listens.
DO $register$
DECLARE
  original record;
  the_artifacts varchar(36)[];
  the_items varchar(36)[];
  the_paths text[];
  the_projects varchar(36)[];
  held_blobs varchar(36)[];
  the_blob varchar(36);
  the_file varchar(36);
  the_version varchar(36);
  the_ordinal integer;
  last_item varchar(36);
  last_file varchar(36);
  touched varchar(36)[] := '{}';
  joined integer := 0;
  left_out integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('rainver.file_storage.register', 0));
  WITH captured AS (
    SELECT s.space_id, s.artifact_id, count(DISTINCT s.source_item_id) AS items, min(s.source_item_id) AS item_id,
           (array_agg(s.captured_at ORDER BY s.captured_at, s.id))[1] AS captured_at,
           (array_agg(s.id ORDER BY s.captured_at, s.id))[1] AS snapshot_id
      FROM public.source_snapshots s
     WHERE s.snapshot_type = 'raw' AND s.artifact_id IS NOT NULL AND s.source_item_id IS NOT NULL
     GROUP BY s.space_id, s.artifact_id
  ), across_spaces AS (
    SELECT storage_path FROM public.artifacts WHERE storage_path IS NOT NULL
     GROUP BY storage_path HAVING count(DISTINCT space_id) > 1
  ), waiting AS (
    SELECT a.* FROM public.artifacts a
     WHERE a.file_version_id IS NULL AND a.storage_path <> ''
       AND a.storage_path !~ '^/' AND a.storage_path !~ '(^|/)\.\.(/|$)'
       AND NOT EXISTS (SELECT 1 FROM across_spaces WHERE across_spaces.storage_path = a.storage_path)
       AND NOT EXISTS (SELECT 1 FROM public.file_blob_locations l WHERE l.backend = 'server_local' AND l.bucket = 'artifacts'
                          AND l.object_key = a.storage_path AND (l.state = 'deleting' OR l.space_id <> a.space_id))
  ), found AS (
    SELECT a.id AS artifact_id, a.storage_path, i.id AS item_id, i.project_id, captured.captured_at, captured.snapshot_id
      FROM waiting a
      JOIN captured ON captured.space_id = a.space_id AND captured.artifact_id = a.id AND captured.items = 1
      JOIN public.source_items i ON i.space_id = a.space_id AND i.id = captured.item_id
     WHERE a.mime_type = 'application/pdf'
    UNION ALL
    SELECT a.id, a.storage_path, NULL, a.project_id, a.created_at, a.id
      FROM waiting a
     WHERE a.artifact_type = 'project_document'
       AND NOT EXISTS (SELECT 1 FROM captured WHERE captured.space_id = a.space_id AND captured.artifact_id = a.id)
  ), batch AS (
    SELECT * FROM (SELECT found.*, dense_rank() OVER (ORDER BY item_id NULLS LAST, CASE WHEN item_id IS NULL THEN artifact_id END) AS object FROM found) ranked
     WHERE object <= 200
  )
  SELECT array_agg(artifact_id ORDER BY object, captured_at, snapshot_id), array_agg(item_id ORDER BY object, captured_at, snapshot_id),
         array_agg(storage_path ORDER BY object, captured_at, snapshot_id), COALESCE(array_agg(DISTINCT project_id) FILTER (WHERE project_id IS NOT NULL), '{}')
    INTO the_artifacts, the_items, the_paths, the_projects FROM batch;

  PERFORM 1 FROM public.projects WHERE id = ANY (the_projects) ORDER BY id FOR KEY SHARE;
  PERFORM 1 FROM public.artifacts WHERE id = ANY (the_artifacts) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.source_items WHERE id = ANY (the_items) ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.files f WHERE f.id IN (
    SELECT u.file_id FROM public.file_uses u WHERE u.source_item_id = ANY (the_items) AND u.removed_at IS NULL) ORDER BY f.id FOR UPDATE;
  SELECT array_agg(l.blob_id) INTO held_blobs FROM public.file_blob_locations l
   WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.object_key = ANY (the_paths);
  PERFORM 1 FROM public.file_blobs WHERE id = ANY (held_blobs) ORDER BY id FOR UPDATE;

  FOR original IN
    SELECT a.id AS artifact_id, a.space_id, a.storage_path, i.id AS item_id, place.id AS location_id, place.blob_id,
           CASE WHEN i.id IS NULL THEN a.project_id ELSE i.project_id END AS project_id,
           CASE WHEN i.id IS NULL THEN a.owner_user_id ELSE i.owner_user_id END AS charged_user_id,
           CASE WHEN i.id IS NULL THEN a.owner_user_id ELSE COALESCE(i.owner_user_id, i.created_by_user_id, c.owner_user_id) END AS holder_user_id,
           i.deleted_at IS NOT NULL AS deleted, CASE WHEN i.id IS NULL THEN a.title ELSE i.title END AS title,
           CASE WHEN i.id IS NULL THEN COALESCE(lower(substring(a.storage_path, '\.[A-Za-z0-9]{1,8}$')), '') ELSE '.pdf' END AS extension
      FROM unnest(the_artifacts, the_items, the_paths) WITH ORDINALITY AS found(artifact_id, item_id, storage_path, position)
      JOIN public.artifacts a ON a.id = found.artifact_id AND a.file_version_id IS NULL AND a.storage_path = found.storage_path
      LEFT JOIN public.source_items i ON i.id = found.item_id
      LEFT JOIN public.source_connections c ON c.space_id = i.space_id AND c.id = i.connection_id
      LEFT JOIN public.file_blob_locations place ON place.backend = 'server_local' AND place.bucket = 'artifacts' AND place.object_key = a.storage_path
     WHERE (place.id IS NULL OR (place.blob_id = ANY (held_blobs) AND place.state <> 'deleting'))
     ORDER BY found.position
  LOOP
    CONTINUE WHEN original.project_id IS NOT NULL AND NOT original.project_id = ANY (the_projects);
    the_blob := original.blob_id;
    IF the_blob IS NULL THEN
      -- Another Artifact of this run may have brought the path.
      SELECT l.blob_id INTO the_blob FROM public.file_blob_locations l
       WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.object_key = original.storage_path;
    END IF;
    IF the_blob IS NULL THEN
      the_blob := gen_random_uuid()::text;
      INSERT INTO public.file_blobs (id, space_id, created_at) VALUES (the_blob, original.space_id, now());
      INSERT INTO public.file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, created_at)
        VALUES (gen_random_uuid()::text, original.space_id, the_blob, 'server_local', 'artifacts', original.storage_path, 'available', now());
    END IF;
    IF NOT the_blob = ANY (touched) THEN touched := touched || the_blob; END IF;

    the_file := NULL;
    IF original.item_id IS NOT NULL THEN
      IF original.item_id = last_item THEN
        the_file := last_file;
      ELSE
        SELECT u.file_id INTO the_file FROM public.file_uses u JOIN public.files f ON f.id = u.file_id
         WHERE u.source_item_id = original.item_id AND u.removed_at IS NULL AND f.trashed_at IS NULL;
      END IF;
    END IF;
    IF the_file IS NULL THEN
      the_file := gen_random_uuid()::text;
      the_ordinal := 1;
      INSERT INTO public.files (id, space_id, holder_user_id, project_id, created_by_user_id, created_at, updated_at, trashed_at, purge_after)
        VALUES (the_file, original.space_id,
          CASE WHEN original.project_id IS NULL THEN COALESCE(original.holder_user_id,
            (SELECT m.user_id FROM public.space_memberships m WHERE m.space_id = original.space_id AND m.role = 'owner' ORDER BY m.created_at, m.id LIMIT 1),
            (SELECT p.created_by_user_id FROM public.spaces p WHERE p.id = original.space_id)) END,
          original.project_id, original.holder_user_id, now(), now(),
          CASE WHEN original.deleted THEN now() END, CASE WHEN original.deleted THEN now() + interval '30 days' END);
      INSERT INTO public.file_uses (id, space_id, file_id, use_kind, source_item_id, artifact_id, first_ordinal, added_by_user_id, created_at, removed_at)
        VALUES (gen_random_uuid()::text, original.space_id, the_file,
          CASE WHEN original.item_id IS NULL THEN 'project_document' ELSE 'source_item' END,
          original.item_id, CASE WHEN original.item_id IS NULL THEN original.artifact_id END,
          1, original.holder_user_id, now(), CASE WHEN original.deleted THEN now() END);
    ELSE
      SELECT max(v.ordinal) + 1 INTO the_ordinal FROM public.file_versions v WHERE v.file_id = the_file;
      UPDATE public.files SET updated_at = now() WHERE id = the_file;
    END IF;
    last_item := original.item_id;
    last_file := the_file;

    the_version := gen_random_uuid()::text;
    INSERT INTO public.file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_by_user_id, created_at)
      VALUES (the_version, original.space_id, the_file, the_ordinal, the_blob,
        COALESCE(NULLIF(left(btrim(original.title), 500), ''), 'document')
          || CASE WHEN right(lower(btrim(original.title)), length(original.extension)) = original.extension THEN '' ELSE original.extension END,
        original.charged_user_id, 'existing', original.holder_user_id, now());
    UPDATE public.artifacts SET file_version_id = the_version WHERE id = original.artifact_id;
    joined := joined + 1;
  END LOOP;

  -- A capture's hash is of its exact bytes only when nothing but captures uses the file and they all agree.
  UPDATE public.file_blobs b SET sha256 = known.sha256
    FROM (SELECT l.blob_id,
                 CASE WHEN bool_and(a.artifact_type = 'source_raw_snapshot') AND count(DISTINCT s.content_hash) = 1
                       AND min(s.content_hash) ~ '^[0-9a-f]{64}$' THEN min(s.content_hash) END AS sha256
            FROM public.file_blob_locations l
            JOIN public.artifacts a ON a.space_id = l.space_id AND a.storage_path = l.object_key
            LEFT JOIN public.source_snapshots s ON s.space_id = a.space_id AND s.artifact_id = a.id AND s.snapshot_type = 'raw'
           WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.blob_id = ANY (touched)
           GROUP BY l.blob_id) known
   WHERE b.id = known.blob_id AND b.verified_at IS NULL AND b.sha256 IS DISTINCT FROM known.sha256;

  PERFORM set_config('rainver.originals_joined', joined::text, true);
  IF joined > 0 THEN RETURN; END IF;
  SELECT count(*) INTO left_out FROM public.artifacts a
   WHERE a.file_version_id IS NULL AND a.storage_path IS NOT NULL
     AND (a.artifact_type = 'project_document' OR (a.mime_type = 'application/pdf' AND EXISTS (
       SELECT 1 FROM public.source_snapshots s WHERE s.space_id = a.space_id AND s.artifact_id = a.id
          AND s.snapshot_type = 'raw' AND s.source_item_id IS NOT NULL)));
  IF left_out > 0 THEN RAISE NOTICE '% stored originals keep being read by their path', left_out; END IF;
END
$register$;


RESET search_path;

-- Annotations, reading places and the note of a PDF, bound to a version of its file. Nothing to backfill, and the previous
-- build goes on: it names its columns when it inserts and reads only its own document types. The stored column rewrites
-- `reader_annotations`, so requests to the Reader wait for that.
ALTER TABLE "reader_annotations" DROP CONSTRAINT "ck_reader_annotations_annotation_type";--> statement-breakpoint
ALTER TABLE "reader_annotations" DROP CONSTRAINT "ck_reader_annotations_document_type";--> statement-breakpoint
ALTER TABLE "reader_positions" DROP CONSTRAINT "ck_reader_positions_document_type";--> statement-breakpoint
ALTER TABLE "reader_document_notes" DROP CONSTRAINT "reader_document_notes_document_type";--> statement-breakpoint
ALTER TABLE "reader_positions" ALTER COLUMN "content_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_positions" ALTER COLUMN "structure_hash" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "file_version_id" varchar(36) GENERATED ALWAYS AS (CASE WHEN document_type = 'file_version' THEN document_id END) STORED;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "page_index" integer;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "sort_offset" integer;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "sort_top" integer;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "reader_annotations_file_version_fkey" FOREIGN KEY ("file_version_id","space_id") REFERENCES "public"."file_versions"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_reader_annotations_file_order" ON "reader_annotations" USING btree ("file_version_id","page_index","sort_offset","sort_top","id") WHERE file_version_id IS NOT NULL AND status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_reader_annotations_file_bookmark" ON "reader_annotations" USING btree ("file_version_id","created_by_user_id","page_index") WHERE annotation_type = 'bookmark' AND status = 'active' AND file_version_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_file_order" CHECK (CASE WHEN document_type = 'file_version'
		THEN page_index IS NOT NULL AND page_index >= 0 AND sort_offset IS NOT NULL AND sort_offset >= 0 AND sort_top IS NOT NULL AND sort_top >= 0
		ELSE page_index IS NULL AND sort_offset IS NULL AND sort_top IS NULL END);--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_file_kind" CHECK (CASE WHEN document_type = 'file_version'
		THEN annotation_type IN ('highlight', 'area', 'bookmark') AND (quote_text <> '') = (annotation_type = 'highlight')
		ELSE annotation_type <> 'area' END);--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_annotation_type" CHECK ((annotation_type)::text = ANY (ARRAY[('highlight'::character varying)::text, ('comment'::character varying)::text, ('excerpt'::character varying)::text, ('bookmark'::character varying)::text, ('area'::character varying)::text]));--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_document_type" CHECK (document_type IN ('source_item', 'source_snapshot', 'research_report', 'research_notebook', 'file_version'));--> statement-breakpoint
ALTER TABLE "reader_positions" ADD CONSTRAINT "ck_reader_positions_hashes" CHECK ((content_hash IS NULL) = (document_type = 'file_version') AND (structure_hash IS NULL) = (document_type = 'file_version'));--> statement-breakpoint
ALTER TABLE "reader_positions" ADD CONSTRAINT "ck_reader_positions_document_type" CHECK (document_type IN ('source_item', 'source_snapshot', 'research_report', 'research_notebook', 'file_version'));--> statement-breakpoint
ALTER TABLE "reader_document_notes" ADD CONSTRAINT "reader_document_notes_document_type" CHECK ("reader_document_notes"."document_type" in ('source_item','source_snapshot','research_report','research_notebook','file'));

RESET search_path;

CREATE TABLE "reader_note_excerpts" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"note_space_id" varchar(36) NOT NULL,
	"created_by_user_id" varchar(36),
	"document_space_id" varchar(36) NOT NULL,
	"document_type" varchar(32) NOT NULL,
	"document_id" varchar(36) NOT NULL,
	"annotation_id" varchar(36) NOT NULL,
	"annotation_type" varchar(32) NOT NULL,
	"color" varchar(32),
	"quote_text" text NOT NULL,
	"page_index" integer,
	"page_label" text,
	"source_title" text NOT NULL,
	"shared" boolean DEFAULT false NOT NULL,
	"plain" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "reader_note_excerpts_document_type" CHECK ("reader_note_excerpts"."document_type" in ('source_item','source_snapshot','research_report','research_notebook','file_version'))
);
--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD CONSTRAINT "reader_note_excerpts_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD CONSTRAINT "reader_note_excerpts_note_space_fk" FOREIGN KEY ("note_id","note_space_id") REFERENCES "public"."space_objects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_reader_note_excerpts_note" ON "reader_note_excerpts" USING btree ("note_id","annotation_id");--> statement-breakpoint
CREATE INDEX "ix_reader_note_excerpts_created_by_user_id" ON "reader_note_excerpts" USING btree ("created_by_user_id");

RESET search_path;

ALTER TABLE "reader_note_excerpts" ALTER COLUMN "annotation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "origin" varchar(16) DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD COLUMN "origin_run_id" varchar(36);--> statement-breakpoint
ALTER TABLE "reader_comments" ADD COLUMN "origin" varchar(16) DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_comments" ADD COLUMN "origin_run_id" varchar(36);--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD COLUMN "question" text;--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD COLUMN "cited_pages" integer[];--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD COLUMN "origin" varchar(16) DEFAULT 'person' NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD COLUMN "origin_run_id" varchar(36);--> statement-breakpoint
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_origin" CHECK (origin IN ('person', 'agent') AND (origin = 'agent' OR origin_run_id IS NULL));--> statement-breakpoint
ALTER TABLE "reader_comments" ADD CONSTRAINT "ck_reader_comments_origin" CHECK (origin IN ('person', 'agent') AND (origin = 'agent' OR origin_run_id IS NULL));--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD CONSTRAINT "reader_note_excerpts_origin" CHECK ("reader_note_excerpts"."origin" in ('person','agent') AND ("reader_note_excerpts"."origin" = 'agent' OR "reader_note_excerpts"."origin_run_id" IS NULL));--> statement-breakpoint
ALTER TABLE "reader_note_excerpts" ADD CONSTRAINT "reader_note_excerpts_answer" CHECK (("reader_note_excerpts"."annotation_type" = 'answer') = ("reader_note_excerpts"."annotation_id" IS NULL));

RESET search_path;

ALTER TABLE "reader_annotations" ADD COLUMN "anchor_tried" varchar(64);--> statement-breakpoint
-- A highlight of a PDF was proven without what stands around it, and an Agent's quote was found without its white space
-- and marks. Each is proven again, by the rule of today, when a model is next to be given it.
UPDATE "reader_annotations" SET "anchor_state" = 'unverified' WHERE "document_type" = 'file_version' AND "annotation_type" = 'highlight' AND "anchor_state" = 'verified';


RESET search_path;

-- An Artifact that shows a stored file has no path of its own any more (ADR 0041, section 6): the version alone says where
-- its bytes lie. No released build that reads such a file by its path can still be running: 0031 and 0032 are applied with
-- the applications stopped. A later build that still writes the path runs on until it is replaced; a PDF it saves in these
-- seconds is refused by the constraint, and saved when it is tried again.
--
-- The constraint needs this lock at the end. Taken first, nothing here waits for somebody who waits for it.
LOCK TABLE public.artifacts IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
-- What 0044 and the starts of the builds since did not join yet, 200 objects at a time. These keep being read by their
-- path: one that two Spaces name, that of an Artifact that raw captures of two items name, and one whose bytes are being
-- removed. So would originals that a running server kept changing while they were being joined: five times in vain is enough.
DO $register$
DECLARE
  original record;
  the_artifacts varchar(36)[];
  the_items varchar(36)[];
  the_paths text[];
  the_projects varchar(36)[];
  held_blobs varchar(36)[];
  the_blob varchar(36);
  blob_space varchar(36);
  place_state text;
  the_file varchar(36);
  the_version varchar(36);
  the_ordinal integer;
  last_item varchar(36);
  last_file varchar(36);
  touched varchar(36)[];
  joined integer;
  fruitless integer := 0;
BEGIN
  LOOP
    WITH captured AS (
      SELECT s.space_id, s.artifact_id, count(DISTINCT s.source_item_id) AS items, min(s.source_item_id) AS item_id,
             (array_agg(s.captured_at ORDER BY s.captured_at, s.id))[1] AS captured_at,
             (array_agg(s.id ORDER BY s.captured_at, s.id))[1] AS snapshot_id
        FROM public.source_snapshots s
       WHERE s.snapshot_type = 'raw' AND s.artifact_id IS NOT NULL AND s.source_item_id IS NOT NULL
       GROUP BY s.space_id, s.artifact_id
    ), across_spaces AS (
      SELECT storage_path FROM public.artifacts WHERE storage_path IS NOT NULL
       GROUP BY storage_path HAVING count(DISTINCT space_id) > 1
    ), waiting AS (
      SELECT a.* FROM public.artifacts a
       WHERE a.file_version_id IS NULL AND a.storage_path <> ''
         AND a.storage_path !~ '^/' AND a.storage_path !~ '(^|/)\.\.(/|$)'
         AND NOT EXISTS (SELECT 1 FROM across_spaces WHERE across_spaces.storage_path = a.storage_path)
         AND NOT EXISTS (SELECT 1 FROM public.file_blob_locations l WHERE l.backend = 'server_local' AND l.bucket = 'artifacts'
                            AND l.object_key = a.storage_path AND (l.state = 'deleting' OR l.space_id <> a.space_id))
    ), found AS (
      SELECT a.id AS artifact_id, a.storage_path, i.id AS item_id, i.project_id, captured.captured_at, captured.snapshot_id
        FROM waiting a
        JOIN captured ON captured.space_id = a.space_id AND captured.artifact_id = a.id AND captured.items = 1
        JOIN public.source_items i ON i.space_id = a.space_id AND i.id = captured.item_id
       WHERE a.mime_type = 'application/pdf'
      UNION ALL
      SELECT a.id, a.storage_path, NULL, a.project_id, a.created_at, a.id
        FROM waiting a
       WHERE a.artifact_type = 'project_document'
         AND NOT EXISTS (SELECT 1 FROM captured WHERE captured.space_id = a.space_id AND captured.artifact_id = a.id)
    ), batch AS (
      SELECT * FROM (SELECT found.*, dense_rank() OVER (ORDER BY item_id NULLS LAST, CASE WHEN item_id IS NULL THEN artifact_id END) AS object FROM found) ranked
       WHERE object <= 200
    )
    SELECT array_agg(artifact_id ORDER BY object, captured_at, snapshot_id), array_agg(item_id ORDER BY object, captured_at, snapshot_id),
           array_agg(storage_path ORDER BY object, captured_at, snapshot_id), COALESCE(array_agg(DISTINCT project_id) FILTER (WHERE project_id IS NOT NULL), '{}')
      INTO the_artifacts, the_items, the_paths, the_projects FROM batch;

    EXIT WHEN the_artifacts IS NULL OR fruitless = 5;
    touched := '{}';
    joined := 0;
    last_item := NULL;
    last_file := NULL;

    PERFORM 1 FROM public.projects WHERE id = ANY (the_projects) ORDER BY id FOR KEY SHARE;
    PERFORM 1 FROM public.source_items WHERE id = ANY (the_items) ORDER BY id FOR UPDATE;
    PERFORM 1 FROM public.files f WHERE f.id IN (
      SELECT u.file_id FROM public.file_uses u WHERE u.source_item_id = ANY (the_items) AND u.removed_at IS NULL) ORDER BY f.id FOR UPDATE;
    SELECT array_agg(l.blob_id) INTO held_blobs FROM public.file_blob_locations l
     WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.object_key = ANY (the_paths)
       AND EXISTS (SELECT 1 FROM public.artifacts a WHERE a.id = ANY (the_artifacts) AND a.space_id = l.space_id AND a.storage_path = l.object_key);
    PERFORM 1 FROM public.file_blobs WHERE id = ANY (held_blobs) ORDER BY id FOR UPDATE;

    FOR original IN
      SELECT a.id AS artifact_id, a.space_id, a.storage_path, i.id AS item_id, place.id AS location_id, place.blob_id,
             CASE WHEN i.id IS NULL THEN a.project_id ELSE i.project_id END AS project_id,
             CASE WHEN i.id IS NULL THEN a.owner_user_id ELSE i.owner_user_id END AS charged_user_id,
             CASE WHEN i.id IS NULL THEN a.owner_user_id ELSE COALESCE(i.owner_user_id, i.created_by_user_id, c.owner_user_id) END AS holder_user_id,
             i.deleted_at IS NOT NULL AS deleted, CASE WHEN i.id IS NULL THEN a.title ELSE i.title END AS title,
             CASE WHEN i.id IS NULL THEN COALESCE(lower(substring(a.storage_path, '\.[A-Za-z0-9]{1,8}$')), '') ELSE '.pdf' END AS extension
        FROM unnest(the_artifacts, the_items, the_paths) WITH ORDINALITY AS found(artifact_id, item_id, storage_path, position)
        JOIN public.artifacts a ON a.id = found.artifact_id AND a.file_version_id IS NULL AND a.storage_path = found.storage_path
        LEFT JOIN public.source_items i ON i.id = found.item_id
        LEFT JOIN public.source_connections c ON c.space_id = i.space_id AND c.id = i.connection_id
        LEFT JOIN public.file_blob_locations place ON place.backend = 'server_local' AND place.bucket = 'artifacts' AND place.object_key = a.storage_path
       WHERE (place.id IS NULL OR (place.space_id = a.space_id AND place.blob_id = ANY (held_blobs) AND place.state <> 'deleting'))
       ORDER BY found.position
    LOOP
      CONTINUE WHEN original.project_id IS NOT NULL AND NOT original.project_id = ANY (the_projects);
      the_blob := original.blob_id;
      IF the_blob IS NULL THEN
        -- Another Artifact of this run may have brought the path. Its content needs no lock here: nobody else sees one of
        -- this run, and any other is held by the version below. A copy given up in between stays, because its removal
        -- asks again, with the content locked, whether a version or an Artifact names it.
        SELECT l.blob_id, l.space_id, l.state INTO the_blob, blob_space, place_state FROM public.file_blob_locations l
         WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.object_key = original.storage_path;
        -- Or another Space may just have taken it, or its bytes were just promised away.
        CONTINUE WHEN blob_space <> original.space_id OR place_state = 'deleting';
      END IF;
      IF the_blob IS NULL THEN
        the_blob := gen_random_uuid()::text;
        INSERT INTO public.file_blobs (id, space_id, created_at) VALUES (the_blob, original.space_id, now());
        INSERT INTO public.file_blob_locations (id, space_id, blob_id, backend, bucket, object_key, state, created_at)
          VALUES (gen_random_uuid()::text, original.space_id, the_blob, 'server_local', 'artifacts', original.storage_path, 'available', now());
      END IF;
      IF NOT the_blob = ANY (touched) THEN touched := touched || the_blob; END IF;

      the_file := NULL;
      IF original.item_id IS NOT NULL THEN
        IF original.item_id = last_item THEN
          the_file := last_file;
        ELSE
          SELECT u.file_id INTO the_file FROM public.file_uses u JOIN public.files f ON f.id = u.file_id
           WHERE u.source_item_id = original.item_id AND u.removed_at IS NULL AND f.trashed_at IS NULL;
        END IF;
      END IF;
      IF the_file IS NULL THEN
        the_file := gen_random_uuid()::text;
        the_ordinal := 1;
        INSERT INTO public.files (id, space_id, holder_user_id, project_id, created_by_user_id, created_at, updated_at, trashed_at, purge_after)
          VALUES (the_file, original.space_id,
            CASE WHEN original.project_id IS NULL THEN COALESCE(original.holder_user_id,
              (SELECT m.user_id FROM public.space_memberships m WHERE m.space_id = original.space_id AND m.role = 'owner' ORDER BY m.created_at, m.id LIMIT 1),
              (SELECT p.created_by_user_id FROM public.spaces p WHERE p.id = original.space_id)) END,
            original.project_id, original.holder_user_id, now(), now(),
            CASE WHEN original.deleted THEN now() END, CASE WHEN original.deleted THEN now() + interval '30 days' END);
        INSERT INTO public.file_uses (id, space_id, file_id, use_kind, source_item_id, artifact_id, first_ordinal, added_by_user_id, created_at, removed_at)
          VALUES (gen_random_uuid()::text, original.space_id, the_file,
            CASE WHEN original.item_id IS NULL THEN 'project_document' ELSE 'source_item' END,
            original.item_id, CASE WHEN original.item_id IS NULL THEN original.artifact_id END,
            1, original.holder_user_id, now(), CASE WHEN original.deleted THEN now() END);
      ELSE
        SELECT max(v.ordinal) + 1 INTO the_ordinal FROM public.file_versions v WHERE v.file_id = the_file;
        UPDATE public.files SET updated_at = now() WHERE id = the_file;
      END IF;
      last_item := original.item_id;
      last_file := the_file;

      the_version := gen_random_uuid()::text;
      INSERT INTO public.file_versions (id, space_id, file_id, ordinal, blob_id, file_name, charged_user_id, origin_kind, created_by_user_id, created_at)
        VALUES (the_version, original.space_id, the_file, the_ordinal, the_blob,
          COALESCE(NULLIF(left(btrim(original.title), 500), ''), 'document')
            || CASE WHEN right(lower(btrim(original.title)), length(original.extension)) = original.extension THEN '' ELSE original.extension END,
          original.charged_user_id, 'existing', original.holder_user_id, now());
      UPDATE public.artifacts SET file_version_id = the_version WHERE id = original.artifact_id;
      joined := joined + 1;
    END LOOP;

    -- A capture's hash is of its exact bytes only when nothing but captures uses the file and they all agree.
    UPDATE public.file_blobs b SET sha256 = known.sha256
      FROM (SELECT l.blob_id,
                   CASE WHEN bool_and(a.artifact_type = 'source_raw_snapshot') AND count(DISTINCT s.content_hash) = 1
                         AND min(s.content_hash) ~ '^[0-9a-f]{64}$' THEN min(s.content_hash) END AS sha256
              FROM public.file_blob_locations l
              JOIN public.artifacts a ON a.space_id = l.space_id AND a.storage_path = l.object_key
              LEFT JOIN public.source_snapshots s ON s.space_id = a.space_id AND s.artifact_id = a.id AND s.snapshot_type = 'raw'
             WHERE l.backend = 'server_local' AND l.bucket = 'artifacts' AND l.blob_id = ANY (touched)
             GROUP BY l.blob_id) known
     WHERE b.id = known.blob_id AND b.verified_at IS NULL AND b.sha256 IS DISTINCT FROM known.sha256;

    fruitless := CASE WHEN joined > 0 THEN 0 ELSE fruitless + 1 END;
  END LOOP;
END
$register$;--> statement-breakpoint
-- After the joining: a path that changes in the same statement would count as another body (`artifacts_access_revision`).
UPDATE public.artifacts SET storage_path = NULL WHERE file_version_id IS NOT NULL AND storage_path IS NOT NULL;--> statement-breakpoint
-- A content kept a second copy where the previous builds looked for it. The best one stays; the sweep removes the others
-- a day later, after it has looked again whether another good one is there.
SELECT 1 FROM public.file_blobs b
 WHERE (SELECT count(*) FROM public.file_blob_locations l WHERE l.blob_id = b.id AND l.state = 'available') > 1
 ORDER BY b.id FOR UPDATE;--> statement-breakpoint
UPDATE public.file_blob_locations l SET state = 'deleting', delete_after = now() + interval '24 hours'
 WHERE l.bucket = 'artifacts' AND l.state = 'available'
   AND NOT EXISTS (SELECT 1 FROM public.artifacts a WHERE a.storage_path = l.object_key)
   AND EXISTS (SELECT 1 FROM public.file_blob_locations better JOIN public.file_blobs b ON b.id = better.blob_id AND b.verified_at IS NOT NULL
                WHERE better.blob_id = l.blob_id AND better.state = 'available'
                  AND (better.bucket = 'files', COALESCE(better.checked_at, '-infinity'), better.id) > (false, COALESCE(l.checked_at, '-infinity'), l.id));--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "ck_artifacts_file_or_path" CHECK (file_version_id IS NULL OR storage_path IS NULL);

RESET search_path;

ALTER TABLE "project_folder_execution_configs" ADD COLUMN "conversation_merge_json" jsonb;

RESET search_path;

ALTER TABLE "notes" ADD COLUMN "display_mode" varchar(16);

RESET search_path;

ALTER TABLE "file_uses" DROP CONSTRAINT "ck_file_uses_endpoint";--> statement-breakpoint
ALTER TABLE "file_uses" ADD COLUMN "note_id" varchar(36);--> statement-breakpoint
CREATE INDEX "ix_file_uses_note" ON "file_uses" USING btree ("note_id") WHERE use_kind = 'note_attachment' AND removed_at IS NULL;--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "ck_file_uses_endpoint" CHECK ((use_kind = 'source_item' AND source_item_id IS NOT NULL AND artifact_id IS NULL AND note_id IS NULL) OR (use_kind = 'project_document' AND artifact_id IS NOT NULL AND source_item_id IS NULL AND note_id IS NULL) OR (use_kind = 'note_attachment' AND note_id IS NOT NULL AND source_item_id IS NULL AND artifact_id IS NULL));

RESET search_path;

ALTER TABLE "file_uses" ADD COLUMN "note_referenced_at" timestamp with time zone;--> statement-breakpoint
-- Restore the historical access decision once, before serving through the indexed use row.
UPDATE file_uses u SET note_referenced_at = u.created_at
 WHERE u.use_kind = 'note_attachment' AND u.removed_at IS NULL AND EXISTS (
   SELECT 1 FROM note_revisions r
    WHERE r.space_id = u.space_id AND r.note_id = u.note_id
      AND jsonb_path_exists(r.content_json, '$.**.attrs.fileId ? (@ == $file)', jsonb_build_object('file', u.id::text))
 );--> statement-breakpoint
-- Older Note purges retained removed uses without their owning Note.
DELETE FROM file_uses u WHERE u.use_kind = 'note_attachment' AND u.removed_at IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM notes n WHERE n.object_id = u.note_id AND n.space_id = u.space_id);--> statement-breakpoint
ALTER TABLE "file_uses" ADD CONSTRAINT "file_uses_note_fkey" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;


RESET search_path;

CREATE TABLE "note_metadata_history" (
	"space_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"revision" integer NOT NULL,
	"snapshot" jsonb NOT NULL,
	"created_by" varchar(36),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "note_metadata_history_revision_key" UNIQUE("space_id","note_id","revision")
);
--> statement-breakpoint
CREATE TABLE "note_tags" (
	"space_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"tag" varchar(100) NOT NULL,
	"from_body" boolean DEFAULT false NOT NULL,
	"manual" boolean DEFAULT false NOT NULL,
	CONSTRAINT "note_tags_note_tag_key" UNIQUE("space_id","note_id","tag"),
	CONSTRAINT "note_tags_origin" CHECK (from_body OR manual)
);
--> statement-breakpoint
CREATE TABLE "note_todos" (
	"space_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"block_id" varchar(256) NOT NULL,
	"label" text NOT NULL,
	"checked" boolean NOT NULL,
	"due_on" varchar(10),
	"task_id" varchar(36),
	"task_space_id" varchar(36),
	CONSTRAINT "note_todos_block_key" UNIQUE("space_id","note_id","block_id")
);
--> statement-breakpoint
CREATE TABLE "private_note_agent_grants" (
	"space_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"agent_id" varchar(36) NOT NULL,
	"owner_id" varchar(36) NOT NULL,
	"can_write" boolean DEFAULT false NOT NULL,
	CONSTRAINT "private_note_agent_grants_key" UNIQUE("space_id","note_id","agent_id")
);
--> statement-breakpoint
CREATE TABLE "note_types" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"builtin" varchar(32),
	"name" varchar(120) NOT NULL,
	"name_zh" varchar(120),
	"display_mode" varchar(16) DEFAULT 'document' NOT NULL,
	"agent_private" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"properties" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"templates" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "note_types_space_id_key" UNIQUE("space_id","id"),
	CONSTRAINT "note_types_space_builtin_key" UNIQUE("space_id","builtin")
);
--> statement-breakpoint
CREATE TABLE "saved_note_views" (
	"user_id" varchar(36) NOT NULL,
	"name" varchar(120) NOT NULL,
	"definition" jsonb NOT NULL,
	CONSTRAINT "saved_note_views_user_id_name_pk" PRIMARY KEY("user_id","name")
);
--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "note_type_id" varchar(36);--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "property_values" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "metadata_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "indexed_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "note_metadata_history" ADD CONSTRAINT "note_metadata_history_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_metadata_history" ADD CONSTRAINT "note_metadata_history_note_id_space_id_notes_object_id_space_id_fk" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_tags" ADD CONSTRAINT "note_tags_note_id_space_id_notes_object_id_space_id_fk" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_todos" ADD CONSTRAINT "note_todos_note_id_space_id_notes_object_id_space_id_fk" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_note_agent_grants" ADD CONSTRAINT "private_note_agent_grants_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_note_agent_grants" ADD CONSTRAINT "private_note_agent_grants_owner_id_users_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_note_agent_grants" ADD CONSTRAINT "private_note_agent_grants_note_id_space_id_notes_object_id_space_id_fk" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_types" ADD CONSTRAINT "note_types_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "saved_note_views" ADD CONSTRAINT "saved_note_views_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "note_tags_lookup" ON "note_tags" USING btree ("space_id","tag","note_id");--> statement-breakpoint
CREATE INDEX "note_todos_due" ON "note_todos" USING btree ("space_id","checked","due_on");--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_type_space_fkey" FOREIGN KEY ("space_id","note_type_id") REFERENCES "public"."note_types"("space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "notes_by_type" ON "notes" USING btree ("space_id","note_type_id");--> statement-breakpoint
CREATE INDEX "notes_pending_body_index" ON "notes" USING btree ("space_id","object_id") WHERE indexed_version = 0;

RESET search_path;

CREATE TABLE "note_markdown_imports" (
	"note_id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"destination" varchar(36) NOT NULL,
	"path" varchar(512) NOT NULL,
	"digest" varchar(64) NOT NULL,
	CONSTRAINT "note_markdown_imports_destination_path_digest" UNIQUE("space_id","user_id","destination","path","digest")
);
--> statement-breakpoint
ALTER TABLE "note_markdown_imports" ADD CONSTRAINT "note_markdown_imports_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_markdown_imports" ADD CONSTRAINT "note_markdown_imports_note_fkey" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

-- Hand-written, as Drizzle knows no functions: the relations every content read gate asks, each stated once.
-- `src/modules/access/contentAccessSql.ts` composes them. They are parameterized views: one SELECT, STABLE, without
-- SET or SECURITY DEFINER, so PostgreSQL inlines each into the statement that names it and plans it with the rest.
-- Keep them so. A rule that is called instead of inlined runs once per row and makes a long list many times slower.
-- `viewer` is text: every id column is varchar, which compares as text.

-- The Spaces a person belongs to.
CREATE FUNCTION public.access_spaces(viewer text) RETURNS TABLE (space_id varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT m.space_id FROM public.space_memberships m WHERE m.user_id = viewer AND m.status = 'active'
$$;
--> statement-breakpoint
-- The Spaces with oversight that a person owns or administers, and how far its oversight reaches.
CREATE FUNCTION public.access_overseen_spaces(viewer text) RETURNS TABLE (space_id varchar, mode varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT s.id, s.oversight_mode FROM public.spaces s JOIN public.space_memberships m ON m.space_id = s.id
   WHERE s.oversight_mode <> 'none' AND m.user_id = viewer AND m.status = 'active' AND m.role IN ('owner', 'admin')
$$;
--> statement-breakpoint
-- The Projects a person reads: any of a personal Space, one they own, one they are a member of.
CREATE FUNCTION public.access_projects(viewer text) RETURNS TABLE (space_id varchar, project_id varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT p.space_id, p.id FROM public.projects p JOIN public.spaces s ON s.id = p.space_id
    LEFT JOIN public.project_members m ON m.space_id = p.space_id AND m.project_id = p.id AND m.user_id = viewer AND m.status = 'active'
   WHERE p.deleted_at IS NULL AND (s.type = 'personal' OR p.owner_user_id = viewer OR m.user_id IS NOT NULL)
$$;
--> statement-breakpoint
-- The rows of one resource type a person holds a grant on.
CREATE FUNCTION public.access_grants(viewer text, resource text) RETURNS TABLE (space_id varchar, resource_id varchar, access_level varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT g.space_id, g.resource_id, g.access_level FROM public.content_access_grants g
   WHERE g.resource_type = resource AND g.grantee_user_id = viewer AND g.revoked_at IS NULL
$$;
--> statement-breakpoint
-- One row when a person is in the conversation's own audience: it was never frozen, or they are recorded for it.
CREATE FUNCTION public.access_conversation(viewer text, conversation_space text, conversation text) RETURNS TABLE (visible boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT true WHERE NOT EXISTS (
      SELECT 1 FROM public.room_conversation_audiences a WHERE a.session_id = conversation AND a.space_id = conversation_space
    ) OR EXISTS (
      SELECT 1 FROM public.room_conversation_audience_members m
       WHERE m.session_id = conversation AND m.space_id = conversation_space AND m.user_id = viewer
    )
$$;
--> statement-breakpoint
-- One row when a Run with this group and conversation belongs to a Room that a person does not read: they are not on its
-- active roster, do not read its Project, or are outside the conversation's own audience. No row for a Run of no Room.
CREATE FUNCTION public.access_refusing_room(viewer text, run_space text, run_group text, run_session text) RETURNS TABLE (room_id varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT COALESCE(g.room_id, c.room_id) FROM (SELECT 1) run
    LEFT JOIN public.agent_run_groups g ON g.id = run_group AND g.space_id = run_space
    LEFT JOIN public.sessions c ON c.id = run_session AND c.space_id = run_space
   WHERE COALESCE(g.room_id, c.room_id) IS NOT NULL AND NOT EXISTS (
     SELECT 1 FROM public.rooms r
       JOIN public.room_user_members m ON m.room_id = r.id AND m.space_id = r.space_id AND m.user_id = viewer AND m.status = 'active'
       JOIN public.access_projects(viewer) p ON p.space_id = r.space_id AND p.project_id = r.project_id
      WHERE r.id = COALESCE(g.room_id, c.room_id) AND r.space_id = run_space AND r.status = 'active'
        AND (COALESCE(g.session_id, c.id) IS NULL
          OR EXISTS (SELECT 1 FROM public.access_conversation(viewer, run_space, COALESCE(g.session_id, c.id)))))
$$;
--> statement-breakpoint
-- The Source connections a person is subscribed to now, through a channel that is not archived.
CREATE FUNCTION public.access_subscribed_connections(viewer text) RETURNS TABLE (space_id varchar, connection_id varchar, library_enabled boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT s.space_id, c.source_connection_id, s.library_enabled FROM public.source_channel_user_subscriptions s
    JOIN public.source_channels c ON c.id = s.source_channel_id AND c.space_id = s.space_id
   WHERE s.user_id = viewer AND s.status = 'subscribed' AND c.status <> 'archived'
$$;
--> statement-breakpoint
-- The closed periods in which a person was subscribed to a Source connection, through a channel that is not archived.
CREATE FUNCTION public.access_past_subscriptions(viewer text) RETURNS TABLE (space_id varchar, connection_id varchar, subscribed_at timestamptz, unsubscribed_at timestamptz)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT w.space_id, c.source_connection_id, w.subscribed_at, w.unsubscribed_at FROM public.source_channel_subscription_windows w
    JOIN public.source_channels c ON c.id = w.source_channel_id AND c.space_id = w.space_id
   WHERE w.user_id = viewer AND w.unsubscribed_at IS NOT NULL AND c.status <> 'archived'
$$;
--> statement-breakpoint
-- The research operations that produced an Artifact: through a report, their Run, or the outputs they recorded.
CREATE FUNCTION public.access_research_origins(artifact text, artifact_space text, artifact_run text) RETURNS TABLE (operation_id varchar)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT o.id FROM public.project_operations o WHERE o.space_id = artifact_space AND o.research_call_json IS NOT NULL AND (
    EXISTS (SELECT 1 FROM public.project_research_reports r WHERE r.space_id = artifact_space AND r.project_id = o.project_id
      AND r.operation_id = o.id AND artifact IN (r.archive_artifact_id, r.evidence_matrix_artifact_id, r.integrity_artifact_id))
    OR (artifact_run IS NOT NULL AND (o.progress_json->>'synthesis_run_id' = artifact_run OR EXISTS (
      SELECT 1 FROM public.workflow_execution_node_runs nr
        JOIN public.workflow_execution_nodes n ON n.id = nr.node_id AND n.space_id = nr.space_id
        JOIN public.workflow_executions e ON e.id = n.execution_id AND e.space_id = n.space_id
       WHERE nr.run_id = artifact_run AND nr.space_id = artifact_space AND e.research_operation_id = o.id)))
    OR COALESCE(o.progress_json->'artifact_ids', '[]'::jsonb) ? artifact)
$$;
--> statement-breakpoint
-- The rules below are written by the source: `pnpm run schema:access-rules` prints them (`src/composition/accessRuleFunctions.ts`).
-- The status of a Space object, which its extension table has.
CREATE OR REPLACE FUNCTION public.space_object_status(object_space text, object text) RETURNS TABLE (status character varying)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT COALESCE((SELECT st0.status FROM knowledge_items st0 WHERE st0.object_id = object AND st0.space_id = object_space), (SELECT st1.status FROM notes st1 WHERE st1.object_id = object AND st1.space_id = object_space), (SELECT st2.status FROM sources st2 WHERE st2.object_id = object AND st2.space_id = object_space), (SELECT st3.status FROM claims st3 WHERE st3.object_id = object AND st3.space_id = object_space), (SELECT st4.status FROM relation_people st4 WHERE st4.object_id = object AND st4.space_id = object_space), (SELECT st5.status FROM relation_organizations st5 WHERE st5.object_id = object AND st5.space_id = object_space), (SELECT st6.lifecycle_status FROM inquiry_threads st6 WHERE st6.object_id = object AND st6.space_id = object_space), (SELECT st7.status FROM decision_cases st7 WHERE st7.object_id = object AND st7.space_id = object_space), (SELECT st8.status FROM experiment_definitions st8 WHERE st8.object_id = object AND st8.space_id = object_space), (SELECT st9.status FROM project_research_workflows st9 WHERE st9.object_id = object AND st9.space_id = object_space))
$$;
--> statement-breakpoint
-- The Source items of every topic, with the columns of source_goal_items: a planned topic's rows, a Channel topic's collected items.
CREATE OR REPLACE FUNCTION public.source_goal_memberships() RETURNS TABLE (id varchar, space_id varchar, goal_id varchar, source_item_id varchar, source_connection_id varchar, binding_id varchar, version_id varchar,
  first_goal_run_id varchar, last_goal_run_id varchar, agent_run_id varchar, selection_status varchar, selection_reason text, selection_source varchar,
  judged_by varchar, judged_at timestamptz, change_evidence_url text, delivery_kind varchar, associated_at timestamptz, updated_at timestamptz)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT gi.id,gi.space_id,gi.goal_id,gi.source_item_id,gi.source_connection_id,gi.binding_id,gi.version_id,
         gi.first_goal_run_id,gi.last_goal_run_id,gi.agent_run_id,gi.selection_status,gi.selection_reason,gi.selection_source,
         gi.judged_by,gi.judged_at,gi.change_evidence_url,gi.delivery_kind,gi.associated_at,gi.updated_at
    FROM source_goal_items gi
  UNION ALL
  SELECT link.id,link.space_id,topic.id,link.source_item_id,ch.source_connection_id,NULL,NULL,
         NULL,NULL,NULL,'unjudged',NULL,'collection',
         NULL,NULL,NULL,'unknown_freshness',link.created_at,link.updated_at
    FROM source_goals topic
    JOIN source_channels ch ON ch.id=topic.legacy_channel_id AND ch.space_id=topic.space_id
    JOIN source_connections channel_source ON channel_source.id=ch.source_connection_id AND channel_source.space_id=ch.space_id
     AND channel_source.deleted_at IS NULL AND channel_source.owner_user_id=topic.owner_user_id
     AND channel_source.project_id IS NOT DISTINCT FROM topic.project_id
    JOIN source_channel_item_links link ON link.source_channel_id=ch.id AND link.space_id=ch.space_id AND link.status='active'
    JOIN source_items channel_item ON channel_item.id=link.source_item_id AND channel_item.space_id=link.space_id
     AND channel_item.connection_id=channel_source.id
   WHERE (topic.legacy_channel_id IS NOT NULL AND topic.active_version_id IS NULL AND topic.compatibility_json->>'scheduler_owner' = 'legacy') AND topic.status<>'deleted'
$$;
--> statement-breakpoint
-- One row when only its owner may read a Run: it holds an owner-only draft, or plugin data that is theirs alone.
CREATE OR REPLACE FUNCTION public.access_owner_only_run(run text, run_space text, run_visibility text, run_session text, run_permissions jsonb, run_taint jsonb) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM (SELECT run AS id, run_space AS space_id, run_visibility AS visibility, run_session AS session_id, run_permissions AS permission_snapshot_json, run_taint AS context_taint_json) owned WHERE (EXISTS (SELECT 1 FROM proposals owner_only_draft
  WHERE owner_only_draft.space_id = owned.space_id AND owner_only_draft.created_by_run_id = owned.id
    AND owner_only_draft.proposal_type IN ('gmail_monitor_create','gmail_digest_create','gmail_setup','gmail_read_delegation','project_member_mailbox_approval','project_resource_grant_revoke','schedule_request','information_follow','file_share','project_resource_grant','project_resource_request'))
  OR EXISTS (SELECT 1 FROM proposal_card_placements owner_only_placement JOIN proposals placed_draft
      ON placed_draft.id = owner_only_placement.proposal_id AND placed_draft.space_id = owner_only_placement.space_id
    WHERE owner_only_placement.space_id = owned.space_id AND owner_only_placement.run_id = owned.id
      AND placed_draft.proposal_type IN ('gmail_monitor_create','gmail_digest_create','gmail_setup','gmail_read_delegation','project_member_mailbox_approval','project_resource_grant_revoke','schedule_request','information_follow','file_share','project_resource_grant','project_resource_request'))
  OR (owned.visibility = 'private' AND COALESCE(owned.permission_snapshot_json->'plugin_tool_pins' ?| ARRAY['source.gmail.mail.read','source.gmail.digest.read','source.gmail.delegated.read']::text[], false))
  OR (COALESCE(owned.context_taint_json->'plugin_reads' @> '[{"plugin_id":"core:browser_page"}]'::jsonb, false)
    AND NOT EXISTS (SELECT 1 FROM sessions browser_session WHERE browser_session.id=owned.session_id
      AND browser_session.space_id=owned.space_id AND browser_session.room_id IS NOT NULL))
  OR COALESCE(jsonb_typeof(owned.permission_snapshot_json) = 'object' AND owned.permission_snapshot_json ? 'sensitive_conversation', false))
$$;
--> statement-breakpoint
-- One row when a person is entitled to what a Source connection delivered at a time.
CREATE OR REPLACE FUNCTION public.access_item_connection(viewer text, connection_space text, connection text, delivered_at timestamp with time zone, library_only boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM source_connections entitling WHERE entitling.space_id = connection_space AND entitling.id = connection AND (((
      entitling.deleted_at IS NULL
      AND entitling.status <> 'archived'
      AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = entitling.space_id)
    AND ((entitling.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = entitling.project_id AND read_project.space_id = entitling.space_id)))
    
    
    
    AND entitling.visibility IN ('private', 'space_shared', 'selected_users')
    AND entitling.access_level IN ('full', 'summary')
    AND (
      entitling.owner_user_id = viewer
      OR (true AND (
        (entitling.visibility = 'space_shared')
        OR (entitling.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = entitling.space_id AND held.resource_id = entitling.id))
        OR false
      ))
    )
  )
    ) AND (
      EXISTS (SELECT 1 FROM access_subscribed_connections(viewer) subscribed
      WHERE subscribed.space_id = entitling.space_id AND subscribed.connection_id = entitling.id AND (subscribed.library_enabled OR NOT library_only)) OR EXISTS (SELECT 1 FROM access_past_subscriptions(viewer) past
      WHERE past.space_id = entitling.space_id AND past.connection_id = entitling.id
        AND delivered_at >= past.subscribed_at AND delivered_at < past.unsubscribed_at)
    ))
      OR (NOT library_only AND (entitling.owner_user_id = viewer AND entitling.deleted_at IS NULL AND entitling.status <> 'archived')))
$$;
--> statement-breakpoint
-- One row when a Source connection's consent admits a person to what it delivered at a time.
CREATE OR REPLACE FUNCTION public.access_consented_connection(viewer text, connection_space text, connection text, delivered_at timestamp with time zone, oversight boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM source_connections consenting WHERE consenting.space_id = connection_space AND consenting.id = connection AND (
      consenting.deleted_at IS NULL
      AND consenting.status <> 'archived'
      AND (
      consenting.owner_user_id = viewer
      OR consenting.consent_json->'allowed_reader_user_ids' @> to_jsonb(viewer::text)
      OR ((
      consenting.deleted_at IS NULL
      AND consenting.status <> 'archived'
      AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = consenting.space_id)
    AND ((consenting.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = consenting.project_id AND read_project.space_id = consenting.space_id)))
    
    
    
    AND consenting.visibility IN ('private', 'space_shared', 'selected_users')
    AND consenting.access_level IN ('full', 'summary')
    AND (
      consenting.owner_user_id = viewer
      OR (true AND (
        (consenting.visibility = 'space_shared')
        OR (consenting.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = consenting.space_id AND held.resource_id = consenting.id))
        OR false
      ))
    )
  )
    ) AND (
      EXISTS (SELECT 1 FROM access_subscribed_connections(viewer) subscribed
      WHERE subscribed.space_id = consenting.space_id AND subscribed.connection_id = consenting.id) OR EXISTS (SELECT 1 FROM access_past_subscriptions(viewer) past
      WHERE past.space_id = consenting.space_id AND past.connection_id = consenting.id
        AND delivered_at >= past.subscribed_at AND delivered_at < past.unsubscribed_at)
    ))
      OR (
        oversight
        AND COALESCE((consenting.consent_json->>'allow_space_admins')::boolean, true)
        AND EXISTS (
          SELECT 1 FROM space_memberships consent_membership
           WHERE consent_membership.space_id = consenting.space_id
             AND consent_membership.user_id = viewer
             AND consent_membership.status = 'active'
             AND consent_membership.role IN ('owner','admin')
        )
      )
      )
    )
$$;
--> statement-breakpoint
-- One row when a person reads a Source item, in full if asked: its own access and its connection's.
CREATE OR REPLACE FUNCTION public.access_source_item(viewer text, item_space text, item text, in_full boolean, oversight boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM source_items reading WHERE reading.space_id = item_space AND reading.id = item AND reading.deleted_at IS NULL AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  )
    AND (reading.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, reading.space_id, reading.connection_id, reading.first_seen_at, false)))
$$;
--> statement-breakpoint
-- One row when a person may open a Source item's own document, in full if asked: the item's access and its connection's consent.
CREATE OR REPLACE FUNCTION public.access_source_document(viewer text, item_space text, item text, in_full boolean, oversight boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM source_items reading WHERE reading.space_id = item_space AND reading.id = item AND reading.deleted_at IS NULL AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  )
    AND (reading.connection_id IS NULL OR EXISTS (
      SELECT 1 FROM access_consented_connection(viewer, reading.space_id, reading.connection_id, date_trunc('milliseconds', reading.first_seen_at), oversight)))
$$;
--> statement-breakpoint
-- One row when a person reads a Space object, in full if asked, by its own access.
CREATE OR REPLACE FUNCTION public.access_space_object(viewer text, object_space text, object text, in_full boolean, oversight boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM space_objects reading WHERE reading.space_id = object_space AND reading.id = object AND reading.deleted_at IS NULL AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.primary_project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.primary_project_id AND read_project.space_id = reading.space_id) OR EXISTS (SELECT 1 FROM space_object_project_shares content_share
    JOIN access_projects(viewer) shared_project ON shared_project.space_id = content_share.space_id AND shared_project.project_id = content_share.project_id
    WHERE content_share.space_id = reading.space_id AND content_share.object_id = reading.id AND content_share.revoked_at IS NULL)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'space_object') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  )
$$;
--> statement-breakpoint
-- What a person has of the saved PDF that a text snapshot was taken from: 0 nothing, 1 summary, 2 full.
CREATE OR REPLACE FUNCTION public.access_pdf_text_level(viewer text, of_snapshot text, oversight boolean) RETURNS integer
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  IF oversight THEN RETURN (SELECT COALESCE((SELECT min(CASE
      WHEN NOT COALESCE((
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = text_raw.space_id)
    AND ((text_raw.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw.project_id AND read_project.space_id = text_raw.space_id)))
    
    
    
    AND text_raw.visibility IN ('private', 'space_shared', 'selected_users')
    AND text_raw.access_level IN ('full', 'summary')
    AND (
      text_raw.owner_user_id = viewer
      OR (true AND (
        (text_raw.visibility = 'space_shared')
        OR (text_raw.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = text_raw.space_id AND held.resource_id = text_raw.id))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw.space_id)
      ))
    )
  ) AND (text_raw_file.id IS NULL OR (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = text_raw_file.space_id)
    AND ((text_raw_file.artifact_type <> 'project_document'
      OR (EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw_file.project_id AND read_project.space_id = text_raw_file.space_id)
        AND (text_raw_file.file_version_id IS NULL OR EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.artifact_id=text_raw_file.id AND shown_use.removed_at IS NULL AND shown_version.id=text_raw_file.file_version_id)))) AND (text_raw_file.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw_file.project_id AND read_project.space_id = text_raw_file.space_id)) AND (text_raw_file.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = text_raw_file.project_folder_id AND read_folder.space_id = text_raw_file.space_id)))
    
    
    
    AND text_raw_file.visibility IN ('private', 'space_shared', 'selected_users')
    AND text_raw_file.access_level IN ('full', 'summary')
    AND (
      text_raw_file.owner_user_id = viewer
      OR (true AND (
        (text_raw_file.visibility = 'space_shared')
        OR (text_raw_file.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = text_raw_file.space_id AND held.resource_id = text_raw_file.id))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw_file.space_id)
      ))
    )
  )), false) THEN 0
      WHEN (CASE
    WHEN text_raw.owner_user_id = viewer THEN 'full'
    WHEN text_raw.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (text_raw.visibility = 'space_shared' AND text_raw.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = text_raw.space_id AND held.resource_id = text_raw.id AND held.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
      ELSE 'summary' END
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw.space_id) THEN 'summary'
    ELSE text_raw.access_level
  END)='full' AND (text_raw_file.id IS NULL OR (CASE
    WHEN text_raw_file.owner_user_id = viewer THEN 'full'
    WHEN text_raw_file.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (text_raw_file.visibility = 'space_shared' AND text_raw_file.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = text_raw_file.space_id AND held.resource_id = text_raw_file.id AND held.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw_file.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
      ELSE 'summary' END
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw_file.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = text_raw_file.space_id) THEN 'summary'
    ELSE text_raw_file.access_level
  END)='full') THEN 2 ELSE 1 END)
    FROM source_snapshots text_raw LEFT JOIN artifacts text_raw_file ON text_raw_file.space_id=text_raw.space_id AND text_raw_file.id=text_raw.artifact_id
    WHERE pdf_text.snapshot_type='extracted' AND text_raw.space_id=pdf_text.space_id AND text_raw.source_item_id=pdf_text.source_item_id AND text_raw.snapshot_type='raw'
      AND (text_raw_file.id IS NULL OR text_raw_file.mime_type='application/pdf') AND (pdf_text.metadata_json->>'raw_source_snapshot_id'=text_raw.id
  OR (pdf_text.metadata_json->>'raw_source_snapshot_id' IS NULL AND pdf_text.metadata_json->>'job_id'=text_raw.metadata_json->>'job_id'))), 2) FROM source_snapshots pdf_text WHERE pdf_text.id = of_snapshot);
  END IF;
  RETURN (SELECT COALESCE((SELECT min(CASE
      WHEN NOT COALESCE((
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = text_raw.space_id)
    AND ((text_raw.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw.project_id AND read_project.space_id = text_raw.space_id)))
    
    
    
    AND text_raw.visibility IN ('private', 'space_shared', 'selected_users')
    AND text_raw.access_level IN ('full', 'summary')
    AND (
      text_raw.owner_user_id = viewer
      OR (true AND (
        (text_raw.visibility = 'space_shared')
        OR (text_raw.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = text_raw.space_id AND held.resource_id = text_raw.id))
        OR false
      ))
    )
  ) AND (text_raw_file.id IS NULL OR (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = text_raw_file.space_id)
    AND ((text_raw_file.artifact_type <> 'project_document'
      OR (EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw_file.project_id AND read_project.space_id = text_raw_file.space_id)
        AND (text_raw_file.file_version_id IS NULL OR EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.artifact_id=text_raw_file.id AND shown_use.removed_at IS NULL AND shown_version.id=text_raw_file.file_version_id)))) AND (text_raw_file.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = text_raw_file.project_id AND read_project.space_id = text_raw_file.space_id)) AND (text_raw_file.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = text_raw_file.project_folder_id AND read_folder.space_id = text_raw_file.space_id)))
    
    
    
    AND text_raw_file.visibility IN ('private', 'space_shared', 'selected_users')
    AND text_raw_file.access_level IN ('full', 'summary')
    AND (
      text_raw_file.owner_user_id = viewer
      OR (true AND (
        (text_raw_file.visibility = 'space_shared')
        OR (text_raw_file.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = text_raw_file.space_id AND held.resource_id = text_raw_file.id))
        OR false
      ))
    )
  )), false) THEN 0
      WHEN (CASE
    WHEN text_raw.owner_user_id = viewer THEN 'full'
    WHEN text_raw.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (text_raw.visibility = 'space_shared' AND text_raw.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = text_raw.space_id AND held.resource_id = text_raw.id AND held.access_level = 'full')
        OR false THEN 'full'
      ELSE 'summary' END
    WHEN false THEN 'full'
    WHEN false THEN 'summary'
    ELSE text_raw.access_level
  END)='full' AND (text_raw_file.id IS NULL OR (CASE
    WHEN text_raw_file.owner_user_id = viewer THEN 'full'
    WHEN text_raw_file.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (text_raw_file.visibility = 'space_shared' AND text_raw_file.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = text_raw_file.space_id AND held.resource_id = text_raw_file.id AND held.access_level = 'full')
        OR false THEN 'full'
      ELSE 'summary' END
    WHEN false THEN 'full'
    WHEN false THEN 'summary'
    ELSE text_raw_file.access_level
  END)='full') THEN 2 ELSE 1 END)
    FROM source_snapshots text_raw LEFT JOIN artifacts text_raw_file ON text_raw_file.space_id=text_raw.space_id AND text_raw_file.id=text_raw.artifact_id
    WHERE pdf_text.snapshot_type='extracted' AND text_raw.space_id=pdf_text.space_id AND text_raw.source_item_id=pdf_text.source_item_id AND text_raw.snapshot_type='raw'
      AND (text_raw_file.id IS NULL OR text_raw_file.mime_type='application/pdf') AND (pdf_text.metadata_json->>'raw_source_snapshot_id'=text_raw.id
  OR (pdf_text.metadata_json->>'raw_source_snapshot_id' IS NULL AND pdf_text.metadata_json->>'job_id'=text_raw.metadata_json->>'job_id'))), 2) FROM source_snapshots pdf_text WHERE pdf_text.id = of_snapshot);
END
$$;
--> statement-breakpoint
-- One row when a person reads a Source snapshot, in full if asked: its own access, its connection's, and the saved PDF its text was taken from.
CREATE OR REPLACE FUNCTION public.access_source_snapshot(viewer text, snapshot_space text, snapshot text, in_full boolean, oversight boolean) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true FROM source_snapshots reading
  LEFT JOIN source_connections reading_connection ON reading_connection.space_id = reading.space_id AND reading_connection.id = reading.connection_id
  LEFT JOIN source_items reading_item ON reading_item.space_id = reading.space_id AND reading_item.id = reading.source_item_id
 WHERE reading.space_id = snapshot_space AND reading.id = snapshot AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  )
    AND (reading.snapshot_type <> 'extracted' OR access_pdf_text_level(viewer, reading.id, oversight) >= CASE WHEN in_full THEN 2 ELSE 1 END)
    AND (reading.connection_id IS NULL OR EXISTS (SELECT 1 FROM access_consented_connection(viewer, reading_connection.space_id, reading_connection.id, COALESCE(reading_item.first_seen_at, reading.captured_at), oversight)))
$$;
--> statement-breakpoint
-- Whether a person reads the outputs of a research operation: its Thread, its Run, and every Source it was made from.
CREATE OR REPLACE FUNCTION public.access_research_outputs(viewer text, of_operation text, oversight boolean) RETURNS boolean
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  IF oversight THEN RETURN (SELECT COALESCE((
 (EXISTS(SELECT 1 FROM space_objects metadata_thread WHERE metadata_thread.id=artifact_origin.research_call_json->>'thread_id' AND metadata_thread.space_id=artifact_origin.space_id AND metadata_thread.primary_project_id=artifact_origin.project_id AND access_reads(viewer, 'space_object', metadata_thread.space_id, metadata_thread.id, true, true)) AND (artifact_origin.research_call_json->>'requested_by_run_id' IS NULL OR (access_reads(viewer, 'run', artifact_origin.space_id, artifact_origin.research_call_json->>'requested_by_run_id', false, true) AND access_run_room(viewer, artifact_origin.space_id, artifact_origin.research_call_json->>'requested_by_run_id'))))
 AND artifact_origin.research_call_json->>'schema_version'='research_call.v1'
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'source_item_ids')='array' THEN artifact_origin.progress_json->'source_item_ids' ELSE '[]'::jsonb END) origin_item_id WHERE NOT EXISTS(SELECT 1 FROM source_items origin_item WHERE origin_item.id=origin_item_id AND origin_item.space_id=artifact_origin.space_id AND (
      (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = origin_item.space_id)
    AND ((origin_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = origin_item.project_id AND read_project.space_id = origin_item.space_id)))
    
    
    
    AND origin_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND origin_item.access_level IN ('full', 'summary')
    AND (
      origin_item.owner_user_id = viewer
      OR (true AND (
        (origin_item.visibility = 'space_shared' AND origin_item.access_level = 'full')
        OR (origin_item.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = origin_item.space_id AND held.resource_id = origin_item.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
      AND (origin_item.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, origin_item.space_id, origin_item.connection_id, origin_item.first_seen_at, false)))
    )))
 AND NOT EXISTS(SELECT 1 FROM (SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.research_call_json->'scope'->'source_channel_ids')='array' THEN artifact_origin.research_call_json->'scope'->'source_channel_ids' ELSE '[]'::jsonb END) AS id UNION SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'channel_ids')='array' THEN artifact_origin.progress_json->'channel_ids' ELSE '[]'::jsonb END)) origin_channel_id WHERE NOT EXISTS(SELECT 1 FROM source_channels origin_channel JOIN source_connections origin_connection ON origin_connection.id=origin_channel.source_connection_id AND origin_connection.space_id=origin_channel.space_id WHERE origin_channel.id=origin_channel_id.id AND origin_channel.space_id=artifact_origin.space_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = origin_connection.space_id)
    AND ((origin_connection.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = origin_connection.project_id AND read_project.space_id = origin_connection.space_id)))
    
    
    
    AND origin_connection.visibility IN ('private', 'space_shared', 'selected_users')
    AND origin_connection.access_level IN ('full', 'summary')
    AND (
      origin_connection.owner_user_id = viewer
      OR (true AND (
        (origin_connection.visibility = 'space_shared' AND origin_connection.access_level = 'full')
        OR (origin_connection.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = origin_connection.space_id AND held.resource_id = origin_connection.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )))
 ), false) FROM project_operations artifact_origin WHERE artifact_origin.id = of_operation);
  END IF;
  RETURN (SELECT COALESCE((
 (EXISTS(SELECT 1 FROM space_objects metadata_thread WHERE metadata_thread.id=artifact_origin.research_call_json->>'thread_id' AND metadata_thread.space_id=artifact_origin.space_id AND metadata_thread.primary_project_id=artifact_origin.project_id AND access_reads(viewer, 'space_object', metadata_thread.space_id, metadata_thread.id, true, false)) AND (artifact_origin.research_call_json->>'requested_by_run_id' IS NULL OR (access_reads(viewer, 'run', artifact_origin.space_id, artifact_origin.research_call_json->>'requested_by_run_id', false, false) AND access_run_room(viewer, artifact_origin.space_id, artifact_origin.research_call_json->>'requested_by_run_id'))))
 AND artifact_origin.research_call_json->>'schema_version'='research_call.v1'
 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'source_item_ids')='array' THEN artifact_origin.progress_json->'source_item_ids' ELSE '[]'::jsonb END) origin_item_id WHERE NOT EXISTS(SELECT 1 FROM source_items origin_item WHERE origin_item.id=origin_item_id AND origin_item.space_id=artifact_origin.space_id AND (
      (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = origin_item.space_id)
    AND ((origin_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = origin_item.project_id AND read_project.space_id = origin_item.space_id)))
    
    
    
    AND origin_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND origin_item.access_level IN ('full', 'summary')
    AND (
      origin_item.owner_user_id = viewer
      OR (true AND (
        (origin_item.visibility = 'space_shared' AND origin_item.access_level = 'full')
        OR (origin_item.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = origin_item.space_id AND held.resource_id = origin_item.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
      AND (origin_item.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, origin_item.space_id, origin_item.connection_id, origin_item.first_seen_at, false)))
    )))
 AND NOT EXISTS(SELECT 1 FROM (SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.research_call_json->'scope'->'source_channel_ids')='array' THEN artifact_origin.research_call_json->'scope'->'source_channel_ids' ELSE '[]'::jsonb END) AS id UNION SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(artifact_origin.progress_json->'channel_ids')='array' THEN artifact_origin.progress_json->'channel_ids' ELSE '[]'::jsonb END)) origin_channel_id WHERE NOT EXISTS(SELECT 1 FROM source_channels origin_channel JOIN source_connections origin_connection ON origin_connection.id=origin_channel.source_connection_id AND origin_connection.space_id=origin_channel.space_id WHERE origin_channel.id=origin_channel_id.id AND origin_channel.space_id=artifact_origin.space_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = origin_connection.space_id)
    AND ((origin_connection.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = origin_connection.project_id AND read_project.space_id = origin_connection.space_id)))
    
    
    
    AND origin_connection.visibility IN ('private', 'space_shared', 'selected_users')
    AND origin_connection.access_level IN ('full', 'summary')
    AND (
      origin_connection.owner_user_id = viewer
      OR (true AND (
        (origin_connection.visibility = 'space_shared' AND origin_connection.access_level = 'full')
        OR (origin_connection.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = origin_connection.space_id AND held.resource_id = origin_connection.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )))
 ), false) FROM project_operations artifact_origin WHERE artifact_origin.id = of_operation);
END
$$;
--> statement-breakpoint
-- What a person has of the Source items and snapshots an Artifact carries the text of: 0 nothing, 1 summary, 2 full.
CREATE OR REPLACE FUNCTION public.access_source_origin_level(viewer text, of_artifact text, oversight boolean) RETURNS integer
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  IF oversight THEN RETURN (SELECT LEAST(COALESCE((SELECT min(access_pdf_text_level(viewer,text_version.id,true)) FROM source_snapshots text_version
    WHERE text_version.space_id=carrying.space_id AND text_version.artifact_id=carrying.id AND text_version.snapshot_type='extracted'), 2), COALESCE(GREATEST((
      SELECT max(CASE WHEN (CASE
    WHEN artifact_item.owner_user_id = viewer THEN 'full'
    WHEN artifact_item.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_item.visibility = 'space_shared' AND artifact_item.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_item.space_id AND held.resource_id = artifact_item.id AND held.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_item.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
      ELSE 'summary' END
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_item.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_item.space_id) THEN 'summary'
    ELSE artifact_item.access_level
  END) = 'full' THEN 2 ELSE 1 END)
        FROM source_items artifact_item
       WHERE artifact_item.space_id = carrying.space_id
         AND artifact_item.deleted_at IS NULL
         AND carrying.id IN (artifact_item.raw_artifact_id, artifact_item.extracted_artifact_id)
         -- A copy of this Artifact cannot itself authorize opening the original.
         AND (artifact_item.source_object_type, artifact_item.source_object_id) IS DISTINCT FROM ('artifact', carrying.id)
         AND (
    (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_item.space_id)
    AND ((artifact_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_item.project_id AND read_project.space_id = artifact_item.space_id)))
    
    
    
    AND artifact_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_item.access_level IN ('full', 'summary')
    AND (
      artifact_item.owner_user_id = viewer
      OR (true AND (
        (artifact_item.visibility = 'space_shared')
        OR (artifact_item.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_item.space_id AND held.resource_id = artifact_item.id))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_item.space_id)
      ))
    )
  )
    AND (artifact_item.connection_id IS NULL OR EXISTS (
      SELECT 1 FROM access_consented_connection(viewer, artifact_item.space_id, artifact_item.connection_id, date_trunc('milliseconds', artifact_item.first_seen_at), true)))
  )
    ), (
      SELECT max(CASE WHEN (CASE
    WHEN artifact_snapshot.owner_user_id = viewer THEN 'full'
    WHEN artifact_snapshot.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_snapshot.visibility = 'space_shared' AND artifact_snapshot.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = artifact_snapshot.space_id AND held.resource_id = artifact_snapshot.id AND held.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
      ELSE 'summary' END
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot.space_id) THEN 'summary'
    ELSE artifact_snapshot.access_level
  END) = 'full'
                     AND (artifact_snapshot.source_item_id IS NULL OR
                          (CASE
    WHEN artifact_snapshot_item.owner_user_id = viewer THEN 'full'
    WHEN artifact_snapshot_item.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_snapshot_item.visibility = 'space_shared' AND artifact_snapshot_item.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_snapshot_item.space_id AND held.resource_id = artifact_snapshot_item.id AND held.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot_item.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
      ELSE 'summary' END
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot_item.space_id AND overseen.mode IN ('content', 'full')) THEN 'full'
    WHEN EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot_item.space_id) THEN 'summary'
    ELSE artifact_snapshot_item.access_level
  END) = 'full')
                     THEN 2 ELSE 1 END)
        FROM source_snapshots artifact_snapshot
        LEFT JOIN source_items artifact_snapshot_item
          ON artifact_snapshot_item.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_item.id = artifact_snapshot.source_item_id
         AND artifact_snapshot_item.deleted_at IS NULL
        LEFT JOIN source_connections artifact_snapshot_connection
          ON artifact_snapshot_connection.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_connection.id = artifact_snapshot.connection_id
       WHERE artifact_snapshot.space_id = carrying.space_id
         AND artifact_snapshot.artifact_id = carrying.id
         AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_snapshot.space_id)
    AND ((artifact_snapshot.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_snapshot.project_id AND read_project.space_id = artifact_snapshot.space_id)))
    
    
    
    AND artifact_snapshot.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_snapshot.access_level IN ('full', 'summary')
    AND (
      artifact_snapshot.owner_user_id = viewer
      OR (true AND (
        (artifact_snapshot.visibility = 'space_shared')
        OR (artifact_snapshot.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = artifact_snapshot.space_id AND held.resource_id = artifact_snapshot.id))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot.space_id)
      ))
    )
  )
         AND (
           (artifact_snapshot_item.id IS NOT NULL
             AND (artifact_snapshot_item.source_object_type, artifact_snapshot_item.source_object_id) IS DISTINCT FROM ('artifact', carrying.id)
             AND (
    (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_snapshot_item.space_id)
    AND ((artifact_snapshot_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_snapshot_item.project_id AND read_project.space_id = artifact_snapshot_item.space_id)))
    
    
    
    AND artifact_snapshot_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_snapshot_item.access_level IN ('full', 'summary')
    AND (
      artifact_snapshot_item.owner_user_id = viewer
      OR (true AND (
        (artifact_snapshot_item.visibility = 'space_shared')
        OR (artifact_snapshot_item.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_snapshot_item.space_id AND held.resource_id = artifact_snapshot_item.id))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = artifact_snapshot_item.space_id)
      ))
    )
  )
    AND (artifact_snapshot_item.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, artifact_snapshot_item.space_id, artifact_snapshot_item.connection_id, artifact_snapshot_item.first_seen_at, false)))
  ))
           OR (
             artifact_snapshot.source_item_id IS NULL
             AND (
               artifact_snapshot.connection_id IS NULL
               OR (
                 artifact_snapshot_connection.deleted_at IS NULL
                 AND artifact_snapshot_connection.status <> 'archived'
                 AND EXISTS (SELECT 1 FROM access_consented_connection(viewer, artifact_snapshot_connection.space_id, artifact_snapshot_connection.id, artifact_snapshot.captured_at, true))
               )
             )
           )
         )
    )), 0)) FROM artifacts carrying WHERE carrying.id = of_artifact);
  END IF;
  RETURN (SELECT LEAST(COALESCE((SELECT min(access_pdf_text_level(viewer,text_version.id,false)) FROM source_snapshots text_version
    WHERE text_version.space_id=carrying.space_id AND text_version.artifact_id=carrying.id AND text_version.snapshot_type='extracted'), 2), COALESCE(GREATEST((
      SELECT max(CASE WHEN (CASE
    WHEN artifact_item.owner_user_id = viewer THEN 'full'
    WHEN artifact_item.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_item.visibility = 'space_shared' AND artifact_item.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_item.space_id AND held.resource_id = artifact_item.id AND held.access_level = 'full')
        OR false THEN 'full'
      ELSE 'summary' END
    WHEN false THEN 'full'
    WHEN false THEN 'summary'
    ELSE artifact_item.access_level
  END) = 'full' THEN 2 ELSE 1 END)
        FROM source_items artifact_item
       WHERE artifact_item.space_id = carrying.space_id
         AND artifact_item.deleted_at IS NULL
         AND carrying.id IN (artifact_item.raw_artifact_id, artifact_item.extracted_artifact_id)
         -- A copy of this Artifact cannot itself authorize opening the original.
         AND (artifact_item.source_object_type, artifact_item.source_object_id) IS DISTINCT FROM ('artifact', carrying.id)
         AND (
    (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_item.space_id)
    AND ((artifact_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_item.project_id AND read_project.space_id = artifact_item.space_id)))
    
    
    
    AND artifact_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_item.access_level IN ('full', 'summary')
    AND (
      artifact_item.owner_user_id = viewer
      OR (true AND (
        (artifact_item.visibility = 'space_shared')
        OR (artifact_item.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_item.space_id AND held.resource_id = artifact_item.id))
        OR false
      ))
    )
  )
    AND (artifact_item.connection_id IS NULL OR EXISTS (
      SELECT 1 FROM access_consented_connection(viewer, artifact_item.space_id, artifact_item.connection_id, date_trunc('milliseconds', artifact_item.first_seen_at), false)))
  )
    ), (
      SELECT max(CASE WHEN (CASE
    WHEN artifact_snapshot.owner_user_id = viewer THEN 'full'
    WHEN artifact_snapshot.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_snapshot.visibility = 'space_shared' AND artifact_snapshot.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = artifact_snapshot.space_id AND held.resource_id = artifact_snapshot.id AND held.access_level = 'full')
        OR false THEN 'full'
      ELSE 'summary' END
    WHEN false THEN 'full'
    WHEN false THEN 'summary'
    ELSE artifact_snapshot.access_level
  END) = 'full'
                     AND (artifact_snapshot.source_item_id IS NULL OR
                          (CASE
    WHEN artifact_snapshot_item.owner_user_id = viewer THEN 'full'
    WHEN artifact_snapshot_item.visibility IN ('space_shared', 'selected_users') THEN
      CASE WHEN (artifact_snapshot_item.visibility = 'space_shared' AND artifact_snapshot_item.access_level = 'full')
        OR EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_snapshot_item.space_id AND held.resource_id = artifact_snapshot_item.id AND held.access_level = 'full')
        OR false THEN 'full'
      ELSE 'summary' END
    WHEN false THEN 'full'
    WHEN false THEN 'summary'
    ELSE artifact_snapshot_item.access_level
  END) = 'full')
                     THEN 2 ELSE 1 END)
        FROM source_snapshots artifact_snapshot
        LEFT JOIN source_items artifact_snapshot_item
          ON artifact_snapshot_item.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_item.id = artifact_snapshot.source_item_id
         AND artifact_snapshot_item.deleted_at IS NULL
        LEFT JOIN source_connections artifact_snapshot_connection
          ON artifact_snapshot_connection.space_id = artifact_snapshot.space_id
         AND artifact_snapshot_connection.id = artifact_snapshot.connection_id
       WHERE artifact_snapshot.space_id = carrying.space_id
         AND artifact_snapshot.artifact_id = carrying.id
         AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_snapshot.space_id)
    AND ((artifact_snapshot.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_snapshot.project_id AND read_project.space_id = artifact_snapshot.space_id)))
    
    
    
    AND artifact_snapshot.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_snapshot.access_level IN ('full', 'summary')
    AND (
      artifact_snapshot.owner_user_id = viewer
      OR (true AND (
        (artifact_snapshot.visibility = 'space_shared')
        OR (artifact_snapshot.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = artifact_snapshot.space_id AND held.resource_id = artifact_snapshot.id))
        OR false
      ))
    )
  )
         AND (
           (artifact_snapshot_item.id IS NOT NULL
             AND (artifact_snapshot_item.source_object_type, artifact_snapshot_item.source_object_id) IS DISTINCT FROM ('artifact', carrying.id)
             AND (
    (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = artifact_snapshot_item.space_id)
    AND ((artifact_snapshot_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = artifact_snapshot_item.project_id AND read_project.space_id = artifact_snapshot_item.space_id)))
    
    
    
    AND artifact_snapshot_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND artifact_snapshot_item.access_level IN ('full', 'summary')
    AND (
      artifact_snapshot_item.owner_user_id = viewer
      OR (true AND (
        (artifact_snapshot_item.visibility = 'space_shared')
        OR (artifact_snapshot_item.visibility = 'selected_users' AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = artifact_snapshot_item.space_id AND held.resource_id = artifact_snapshot_item.id))
        OR false
      ))
    )
  )
    AND (artifact_snapshot_item.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, artifact_snapshot_item.space_id, artifact_snapshot_item.connection_id, artifact_snapshot_item.first_seen_at, false)))
  ))
           OR (
             artifact_snapshot.source_item_id IS NULL
             AND (
               artifact_snapshot.connection_id IS NULL
               OR (
                 artifact_snapshot_connection.deleted_at IS NULL
                 AND artifact_snapshot_connection.status <> 'archived'
                 AND EXISTS (SELECT 1 FROM access_consented_connection(viewer, artifact_snapshot_connection.space_id, artifact_snapshot_connection.id, artifact_snapshot.captured_at, false))
               )
             )
           )
         )
    )), 0)) FROM artifacts carrying WHERE carrying.id = of_artifact);
END
$$;
--> statement-breakpoint
-- Whether a person reads a row of a content resource type, in full if asked, by its own access.
CREATE OR REPLACE FUNCTION public.access_reads(viewer text, resource text, row_space text, row_id text, in_full boolean, oversight boolean) RETURNS boolean
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  IF resource = 'space_object' THEN RETURN EXISTS (SELECT 1 FROM space_objects reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.primary_project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.primary_project_id AND read_project.space_id = reading.space_id) OR EXISTS (SELECT 1 FROM space_object_project_shares content_share
    JOIN access_projects(viewer) shared_project ON shared_project.space_id = content_share.space_id AND shared_project.project_id = content_share.project_id
    WHERE content_share.space_id = reading.space_id AND content_share.object_id = reading.id AND content_share.revoked_at IS NULL)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'space_object') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'memory' THEN RETURN EXISTS (SELECT 1 FROM memory_entries reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'memory') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'task' THEN RETURN EXISTS (SELECT 1 FROM tasks reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'task') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'artifact' THEN RETURN EXISTS (SELECT 1 FROM artifacts reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.artifact_type <> 'project_document'
      OR (EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)
        AND (reading.file_version_id IS NULL OR EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.artifact_id=reading.id AND shown_use.removed_at IS NULL AND shown_version.id=reading.file_version_id)))) AND (reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    AND NOT EXISTS(SELECT 1 FROM (SELECT operation_id FROM access_research_origins(reading.id,reading.space_id,reading.run_id) OFFSET 0) produced WHERE NOT access_research_outputs(viewer,produced.operation_id,oversight))
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'run' THEN RETURN EXISTS (SELECT 1 FROM runs reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    AND NOT COALESCE((reading.session_id IS NULL AND reading.project_id IS NULL
          AND reading.contract_snapshot_json #>> '{policy_context_json,managed_execution}' IN ('reader_question')), false)
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (NOT COALESCE(EXISTS (SELECT 1 FROM access_owner_only_run(reading.id, reading.space_id, reading.visibility, reading.session_id, reading.permission_snapshot_json, reading.context_taint_json)), false) AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'run') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'proposal' THEN RETURN EXISTS (SELECT 1 FROM proposals reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (NOT COALESCE(reading.proposal_type IN ('gmail_monitor_create','gmail_digest_create','gmail_setup','gmail_read_delegation','project_member_mailbox_approval','project_resource_grant_revoke','schedule_request','information_follow','file_share','project_resource_grant','project_resource_request'), false) AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'proposal') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'activity' THEN RETURN EXISTS (SELECT 1 FROM activity_records reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (NOT COALESCE((reading.activity_type = 'operational_alert' AND reading.payload_json->>'alert_kind' IN ('gmail_monitor_matches','gmail_monitoring_health','phd_opportunity_update','phd_application_reminder','project_daily_digest')), false) AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'activity') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'agent' THEN RETURN EXISTS (SELECT 1 FROM agents reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.access_project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.access_project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'agent') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'source_connection' THEN RETURN EXISTS (SELECT 1 FROM source_connections reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'source_item' THEN RETURN EXISTS (SELECT 1 FROM source_items reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'source_snapshot' THEN RETURN EXISTS (SELECT 1 FROM source_snapshots reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'extracted_evidence' THEN RETURN EXISTS (SELECT 1 FROM extracted_evidence reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'extracted_evidence') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'imported_session' THEN RETURN EXISTS (SELECT 1 FROM imported_sessions reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'imported_session') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'token_usage_event' THEN RETURN EXISTS (SELECT 1 FROM token_usage_events reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)) AND (reading.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = reading.project_folder_id AND read_folder.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'token_usage_event') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  IF resource = 'reader_annotation' THEN RETURN EXISTS (SELECT 1 FROM reader_annotations reading WHERE reading.space_id = row_space AND reading.id = row_id AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = reading.space_id)
    AND ((reading.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = reading.project_id AND read_project.space_id = reading.space_id)))
    
    
    
    AND reading.visibility IN ('private', 'space_shared', 'selected_users')
    AND reading.access_level IN ('full', 'summary')
    AND (
      reading.owner_user_id = viewer
      OR (true AND (
        (reading.visibility = 'space_shared' AND (NOT in_full OR reading.access_level = 'full'))
        OR (reading.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'reader_annotation') held
    WHERE held.space_id = reading.space_id AND held.resource_id = reading.id AND (NOT in_full OR held.access_level = 'full')))
        OR (oversight AND EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = reading.space_id AND (NOT in_full OR overseen.mode IN ('content', 'full'))))
      ))
    )
  ));
  END IF;
  RAISE EXCEPTION 'unknown content resource type %', resource;
END
$$;
--> statement-breakpoint
-- Whether the Room of a Run, if it has one, admits a person.
CREATE OR REPLACE FUNCTION public.access_run_room(viewer text, run_space text, run text) RETURNS boolean
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  RETURN (NOT EXISTS (SELECT 1 FROM runs room_read_run
    CROSS JOIN LATERAL access_refusing_room(viewer, room_read_run.space_id, room_read_run.run_group_id, room_read_run.session_id)
    WHERE room_read_run.id = run AND room_read_run.space_id = run_space));
END
$$;
--> statement-breakpoint
-- One row when a person reads every Run whose work a workspace change set carries, its own and those of the change sets it adopted.
CREATE OR REPLACE FUNCTION public.access_change_contributors(viewer text, change_space text, change text) RETURNS TABLE (admitted boolean)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT true WHERE NOT EXISTS(WITH RECURSIVE lineage AS (
  SELECT id,workspace_id,space_id,originating_run_id,verification_json FROM workspace_change_sets WHERE id=change AND space_id=change_space
  UNION
  SELECT child.id,child.workspace_id,child.space_id,child.originating_run_id,child.verification_json FROM lineage parent
   JOIN execution_workspaces w ON w.parent_workspace_id=parent.workspace_id AND w.space_id=parent.space_id
   JOIN workspace_change_sets child ON child.workspace_id=w.id AND child.space_id=parent.space_id AND child.state IN ('integrated','no_changes')
   WHERE COALESCE(jsonb_typeof(parent.verification_json->'adopted_child_change_ids'),'null')<>'array'
    OR (parent.verification_json->'adopted_child_change_ids') ? child.id
 ), contributor_ids AS (
  SELECT originating_run_id AS id,space_id FROM lineage
  UNION SELECT b.run_id,b.space_id FROM execution_workspace_runs b JOIN lineage c ON c.id=b.change_set_id AND c.space_id=b.space_id
  UNION SELECT v.id,c.space_id FROM lineage c CROSS JOIN LATERAL jsonb_array_elements_text(
   CASE WHEN jsonb_typeof(c.verification_json->'contributor_run_ids')='array' THEN c.verification_json->'contributor_run_ids' ELSE '[]'::jsonb END) v(id)
 )
  SELECT 1 FROM contributor_ids ci
  -- Keep the primary-key lookup inside each lineage, including a missing Run.
  LEFT JOIN LATERAL (
    SELECT r.* FROM runs r WHERE r.id=ci.id AND r.space_id=ci.space_id OFFSET 0
  ) contributor ON true
  WHERE contributor.id IS NULL OR NOT (true AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = contributor.space_id)
    AND ((contributor.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = contributor.project_id AND read_project.space_id = contributor.space_id)) AND (contributor.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = contributor.project_folder_id AND read_folder.space_id = contributor.space_id)))
    
    AND NOT COALESCE((contributor.session_id IS NULL AND contributor.project_id IS NULL
          AND contributor.contract_snapshot_json #>> '{policy_context_json,managed_execution}' IN ('reader_question')), false)
    
    AND contributor.visibility IN ('private', 'space_shared', 'selected_users')
    AND contributor.access_level IN ('full', 'summary')
    AND (
      contributor.owner_user_id = viewer
      OR (NOT COALESCE(EXISTS (SELECT 1 FROM access_owner_only_run(contributor.id, contributor.space_id, contributor.visibility, contributor.session_id, contributor.permission_snapshot_json, contributor.context_taint_json)), false) AND (
        (contributor.visibility = 'space_shared' AND contributor.access_level = 'full')
        OR (contributor.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'run') held
    WHERE held.space_id = contributor.space_id AND held.resource_id = contributor.id AND held.access_level = 'full'))
        OR EXISTS (SELECT 1 FROM access_overseen_spaces(viewer) overseen WHERE overseen.space_id = contributor.space_id AND overseen.mode IN ('content', 'full'))
      ))
    )
  )
  AND NOT EXISTS (SELECT 1 FROM runs room_read_run
    CROSS JOIN LATERAL access_refusing_room(viewer, room_read_run.space_id, room_read_run.run_group_id, room_read_run.session_id)
    WHERE room_read_run.id = contributor.id AND room_read_run.space_id = contributor.space_id)
  AND NOT (CASE WHEN jsonb_typeof(contributor.contract_snapshot_json->'workflow_input_json')='object'
   THEN (contributor.contract_snapshot_json->'workflow_input_json') ?| array['reading_method','reading_method_trial','reading_method_generation','project_reading_theme'] ELSE false END)
  AND (contributor.session_id IS NULL OR EXISTS(SELECT 1 FROM sessions contributor_session WHERE contributor_session.id=contributor.session_id
   AND contributor_session.space_id=contributor.space_id AND contributor_session.status='active'
    AND (contributor_session.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = contributor_session.project_id AND read_project.space_id = contributor_session.space_id))
    AND ((contributor_session.room_id IS NULL AND contributor_session.user_id=viewer) OR EXISTS (
      SELECT 1 FROM rooms session_room JOIN room_user_members session_member
        ON session_member.space_id=session_room.space_id AND session_member.room_id=session_room.id
        AND session_member.user_id=viewer AND session_member.status='active'
      WHERE session_room.id=contributor_session.room_id AND session_room.space_id=contributor_session.space_id AND session_room.status='active'
    ) AND EXISTS (SELECT 1 FROM access_conversation(viewer, contributor_session.space_id, contributor_session.id)))))))
$$;
--> statement-breakpoint
-- The usage rows as a person may see them: nothing in the row of a Run that they may not know of names it.
CREATE OR REPLACE FUNCTION public.access_usage(viewer text) RETURNS TABLE (id varchar, space_id varchar, owner_user_id varchar, visibility varchar, access_level varchar, event_type varchar, source_type varchar, execution_channel varchar, runtime_key varchar, provider_id varchar, provider_type varchar, provider_name_snapshot varchar, vendor varchar, model varchar, task varchar, agent_id varchar, project_id varchar, project_folder_id varchar, occurred_at timestamp with time zone, recorded_at timestamp with time zone, input_tokens integer, output_tokens integer, total_tokens integer, cache_creation_input_tokens integer, cache_creation_1h_input_tokens integer, cache_read_input_tokens integer, reasoning_tokens integer, request_count integer, estimated_cost_usd numeric, cost_accuracy varchar, usage_details_json jsonb, total_tokens_source varchar, usage_accuracy varchar, created_at timestamp with time zone, run_id varchar, root_run_id varchar, parent_run_id varchar, run_group_id varchar, session_id varchar, external_session_id varchar, session_path text, session_name varchar, source_resource_type varchar, source_resource_id varchar, meter_subject_type varchar, meter_subject_id varchar, dimensions_json jsonb, metadata_json jsonb)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
SELECT u.id, u.space_id, u.owner_user_id, u.visibility, u.access_level, u.event_type, u.source_type, u.execution_channel, u.runtime_key, u.provider_id, u.provider_type, u.provider_name_snapshot, u.vendor, u.model, u.task, u.agent_id, u.project_id, u.project_folder_id, u.occurred_at, u.recorded_at, u.input_tokens, u.output_tokens, u.total_tokens, u.cache_creation_input_tokens, u.cache_creation_1h_input_tokens, u.cache_read_input_tokens, u.reasoning_tokens, u.request_count, u.estimated_cost_usd, u.cost_accuracy, u.usage_details_json, u.total_tokens_source, u.usage_accuracy, u.created_at,
    CASE WHEN withheld_run.id IS NULL THEN u.run_id ELSE NULL END AS run_id,
    CASE WHEN withheld_run.id IS NULL THEN u.root_run_id ELSE NULL END AS root_run_id,
    CASE WHEN withheld_run.id IS NULL THEN u.parent_run_id ELSE NULL END AS parent_run_id,
    CASE WHEN withheld_run.id IS NULL THEN u.run_group_id ELSE NULL END AS run_group_id,
    CASE WHEN withheld_run.id IS NULL THEN u.session_id ELSE NULL END AS session_id,
    CASE WHEN withheld_run.id IS NULL THEN u.external_session_id ELSE NULL END AS external_session_id,
    CASE WHEN withheld_run.id IS NULL THEN u.session_path ELSE NULL END AS session_path,
    CASE WHEN withheld_run.id IS NULL THEN u.session_name ELSE NULL END AS session_name,
    CASE WHEN withheld_run.id IS NULL THEN u.source_resource_type ELSE NULL END AS source_resource_type,
    CASE WHEN withheld_run.id IS NULL THEN u.source_resource_id ELSE NULL END AS source_resource_id,
    CASE WHEN withheld_run.id IS NULL THEN u.meter_subject_type ELSE CASE WHEN u.owner_user_id IS NULL THEN 'space' ELSE 'user' END END AS meter_subject_type,
    CASE WHEN withheld_run.id IS NULL THEN u.meter_subject_id ELSE COALESCE(u.owner_user_id, u.space_id) END AS meter_subject_id,
    CASE WHEN withheld_run.id IS NULL THEN u.dimensions_json ELSE '{}'::jsonb END AS dimensions_json,
    CASE WHEN withheld_run.id IS NULL THEN u.metadata_json ELSE jsonb_strip_nulls(jsonb_build_object('request_count_known', u.metadata_json->'request_count_known')) END AS metadata_json
  FROM token_usage_events u
  LEFT JOIN runs withheld_run ON withheld_run.id = u.run_id AND withheld_run.instructed_by_user_id IS DISTINCT FROM viewer AND COALESCE((withheld_run.session_id IS NULL AND withheld_run.project_id IS NULL
          AND withheld_run.contract_snapshot_json #>> '{policy_context_json,managed_execution}' IN ('reader_question')), false)
$$;
--> statement-breakpoint
-- A person's active grant on a row, with its revision, or '-'.
CREATE OR REPLACE FUNCTION public.access_grant_generation(viewer text, resource_space text, resource_type text, resource text) RETURNS text
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  RETURN (COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=resource_space AND g.resource_type=access_grant_generation.resource_type AND g.resource_id=resource AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-'));
END
$$;
--> statement-breakpoint
-- What admits a person to what a Source connection delivered at a time, with the revisions it rests on, by the gate that reads it.
CREATE OR REPLACE FUNCTION public.access_connection_basis(viewer text, connection text, delivered_at timestamp with time zone, mode text) RETURNS text
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  IF mode = 'library' THEN RETURN (SELECT (CASE WHEN basis.id IS NULL THEN '-'
    
    
    ELSE COALESCE(
      (SELECT 'window:' || string_agg(basis_window.id || '#' || basis_window_channel.access_revision::text || '#lib' || COALESCE((SELECT basis_library.library_revision::text
      FROM source_channel_user_subscriptions basis_library WHERE basis_library.space_id=basis_window.space_id
       AND basis_library.source_channel_id=basis_window.source_channel_id AND basis_library.user_id=basis_window.user_id), '-'), ',' ORDER BY basis_window.id)
         FROM source_channel_subscription_windows basis_window JOIN source_channels basis_window_channel ON basis_window_channel.id=basis_window.source_channel_id
      AND basis_window_channel.space_id=basis_window.space_id AND basis_window_channel.status <> 'archived'
    WHERE basis_window.space_id=basis.space_id AND basis_window_channel.source_connection_id=basis.id AND basis_window.user_id=viewer
          AND delivered_at >= basis_window.subscribed_at
          AND (basis_window.unsubscribed_at IS NULL OR delivered_at < basis_window.unsubscribed_at)
          AND (basis_window.unsubscribed_at IS NOT NULL OR EXISTS (SELECT 1 FROM source_channel_user_subscriptions open_library
            WHERE open_library.space_id=basis_window.space_id AND open_library.source_channel_id=basis_window.source_channel_id
              AND open_library.user_id=basis_window.user_id AND open_library.status='subscribed' AND open_library.library_enabled = true))) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      (SELECT 'live:' || string_agg(basis_live.id || '@' || basis_live.access_revision::text || '#' || basis_live_channel.access_revision::text || '#lib' || COALESCE((SELECT basis_library.library_revision::text
      FROM source_channel_user_subscriptions basis_library WHERE basis_library.space_id=basis_live.space_id
       AND basis_library.source_channel_id=basis_live.source_channel_id AND basis_library.user_id=basis_live.user_id), '-'),
              ',' ORDER BY basis_live.id)
         FROM source_channel_user_subscriptions basis_live JOIN source_channels basis_live_channel ON basis_live_channel.id=basis_live.source_channel_id
      AND basis_live_channel.space_id=basis_live.space_id AND basis_live_channel.status <> 'archived'
    WHERE basis_live.space_id=basis.space_id AND basis_live_channel.source_connection_id=basis.id AND basis_live.user_id=viewer AND basis_live.status = 'subscribed'
          AND basis_live.library_enabled = true) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      '-') END) FROM source_connections basis WHERE basis.id = connection);
  END IF;
  IF mode = 'consent' THEN RETURN (SELECT (CASE WHEN basis.id IS NULL THEN '-'
    WHEN basis.owner_user_id = viewer THEN 'owner'
    WHEN basis.consent_json->'allowed_reader_user_ids' @> to_jsonb(viewer::text) THEN 'consent'
    ELSE COALESCE(
      (SELECT 'window:' || string_agg(basis_window.id || '#' || basis_window_channel.access_revision::text, ',' ORDER BY basis_window.id)
         FROM source_channel_subscription_windows basis_window JOIN source_channels basis_window_channel ON basis_window_channel.id=basis_window.source_channel_id
      AND basis_window_channel.space_id=basis_window.space_id AND basis_window_channel.status <> 'archived'
    WHERE basis_window.space_id=basis.space_id AND basis_window_channel.source_connection_id=basis.id AND basis_window.user_id=viewer
          AND delivered_at >= basis_window.subscribed_at
          AND (basis_window.unsubscribed_at IS NULL OR delivered_at < basis_window.unsubscribed_at)) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      (SELECT 'live:' || string_agg(basis_live.id || '@' || basis_live.access_revision::text || '#' || basis_live_channel.access_revision::text,
              ',' ORDER BY basis_live.id)
         FROM source_channel_user_subscriptions basis_live JOIN source_channels basis_live_channel ON basis_live_channel.id=basis_live.source_channel_id
      AND basis_live_channel.space_id=basis_live.space_id AND basis_live_channel.status <> 'archived'
    WHERE basis_live.space_id=basis.space_id AND basis_live_channel.source_connection_id=basis.id AND basis_live.user_id=viewer AND basis_live.status = 'subscribed'
          ) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      '-') END) FROM source_connections basis WHERE basis.id = connection);
  END IF;
  IF mode = 'item' THEN RETURN (SELECT (CASE WHEN basis.id IS NULL THEN '-'
    WHEN basis.owner_user_id = viewer THEN 'owner'
    
    ELSE COALESCE(
      (SELECT 'window:' || string_agg(basis_window.id || '#' || basis_window_channel.access_revision::text, ',' ORDER BY basis_window.id)
         FROM source_channel_subscription_windows basis_window JOIN source_channels basis_window_channel ON basis_window_channel.id=basis_window.source_channel_id
      AND basis_window_channel.space_id=basis_window.space_id AND basis_window_channel.status <> 'archived'
    WHERE basis_window.space_id=basis.space_id AND basis_window_channel.source_connection_id=basis.id AND basis_window.user_id=viewer
          AND delivered_at >= basis_window.subscribed_at
          AND (basis_window.unsubscribed_at IS NULL OR delivered_at < basis_window.unsubscribed_at)) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      (SELECT 'live:' || string_agg(basis_live.id || '@' || basis_live.access_revision::text || '#' || basis_live_channel.access_revision::text,
              ',' ORDER BY basis_live.id)
         FROM source_channel_user_subscriptions basis_live JOIN source_channels basis_live_channel ON basis_live_channel.id=basis_live.source_channel_id
      AND basis_live_channel.space_id=basis_live.space_id AND basis_live_channel.status <> 'archived'
    WHERE basis_live.space_id=basis.space_id AND basis_live_channel.source_connection_id=basis.id AND basis_live.user_id=viewer AND basis_live.status = 'subscribed'
          ) || (CASE WHEN basis.visibility = 'selected_users' THEN '|acl:' || COALESCE((
    SELECT g.id || '@' || g.access_revision::text FROM content_access_grants g
     WHERE g.space_id=basis.space_id AND g.resource_type='source_connection' AND g.resource_id=basis.id AND g.grantee_user_id=viewer
       AND g.revoked_at IS NULL ORDER BY g.id LIMIT 1), '-') ELSE '' END),
      '-') END) FROM source_connections basis WHERE basis.id = connection);
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- Whether a person still reads everything that a deep read, an analysis or a reading history was made from.
CREATE OR REPLACE FUNCTION public.access_source_context(viewer text, of_artifact text) RETURNS boolean
LANGUAGE plpgsql STABLE COST 10000 PARALLEL SAFE AS $$
BEGIN
  RETURN (SELECT ((made.metadata_json->'deep_read' IS NULL OR (
    made.owner_user_id=viewer
    AND EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = made.metadata_json->'deep_read'->>'project_id' AND read_project.space_id = made.space_id)
    AND (made.metadata_json->'deep_read'->'original' IS NULL OR made.metadata_json->'deep_read'->'original'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_snapshots deep_original JOIN artifacts deep_original_artifact ON deep_original_artifact.id=deep_original.artifact_id AND deep_original_artifact.space_id=deep_original.space_id
      LEFT JOIN source_connections deep_original_source ON deep_original_source.space_id=deep_original.space_id AND deep_original_source.id=deep_original.connection_id
      WHERE deep_original.space_id=made.space_id AND deep_original.id=made.metadata_json->'deep_read'->'original'->>'snapshot_id'
      AND deep_original.artifact_id=made.metadata_json->'deep_read'->'original'->>'artifact_id' AND deep_original.content_hash=made.metadata_json->'deep_read'->'original'->>'content_hash'
      AND (CASE WHEN deep_original.snapshot_type='extracted' THEN access_pdf_text_level(viewer,deep_original.id,false) ELSE 2 END)=2
      AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = deep_original.space_id)
    AND ((deep_original.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = deep_original.project_id AND read_project.space_id = deep_original.space_id)))
    
    
    
    AND deep_original.visibility IN ('private', 'space_shared', 'selected_users')
    AND deep_original.access_level IN ('full', 'summary')
    AND (
      deep_original.owner_user_id = viewer
      OR (true AND (
        (deep_original.visibility = 'space_shared' AND deep_original.access_level = 'full')
        OR (deep_original.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = deep_original.space_id AND held.resource_id = deep_original.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
      AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = deep_original_artifact.space_id)
    AND ((deep_original_artifact.artifact_type <> 'project_document'
      OR (EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = deep_original_artifact.project_id AND read_project.space_id = deep_original_artifact.space_id)
        AND (deep_original_artifact.file_version_id IS NULL OR EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.artifact_id=deep_original_artifact.id AND shown_use.removed_at IS NULL AND shown_version.id=deep_original_artifact.file_version_id)))) AND (deep_original_artifact.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = deep_original_artifact.project_id AND read_project.space_id = deep_original_artifact.space_id)) AND (deep_original_artifact.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = deep_original_artifact.project_folder_id AND read_folder.space_id = deep_original_artifact.space_id)))
    
    
    AND NOT EXISTS(SELECT 1 FROM (SELECT operation_id FROM access_research_origins(deep_original_artifact.id,deep_original_artifact.space_id,deep_original_artifact.run_id) OFFSET 0) produced WHERE NOT access_research_outputs(viewer,produced.operation_id,false))
    AND deep_original_artifact.visibility IN ('private', 'space_shared', 'selected_users')
    AND deep_original_artifact.access_level IN ('full', 'summary')
    AND (
      deep_original_artifact.owner_user_id = viewer
      OR (true AND (
        (deep_original_artifact.visibility = 'space_shared' AND deep_original_artifact.access_level = 'full')
        OR (deep_original_artifact.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = deep_original_artifact.space_id AND held.resource_id = deep_original_artifact.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
      AND (deep_original.connection_id IS NULL OR (EXISTS (SELECT 1 FROM access_consented_connection(viewer, deep_original_source.space_id, deep_original_source.id, deep_original.captured_at, false)) AND (deep_original_source.capture_policy<>'reference_only' AND deep_original_source.policy_json->>'retention_policy' IN ('full_text','full_snapshot','archived')) AND (made.metadata_json->>'reading_analysis_destination'='internal_process' OR (made.metadata_json->>'reading_analysis_destination'='local_provider' AND COALESCE(deep_original_source.policy_json->>'source_egress_class',CASE WHEN deep_original_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (deep_original_source.consent_json->>'allow_local_provider_egress'='true' OR deep_original_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END) IN ('local_provider_allowed','external_provider_allowed') AND (deep_original_source.consent_json->>'allow_local_provider_egress'='true' OR deep_original_source.consent_json->>'allow_external_model_egress'='true')) OR (made.metadata_json->>'reading_analysis_destination'='external_provider' AND COALESCE(deep_original_source.policy_json->>'source_egress_class',CASE WHEN deep_original_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (deep_original_source.consent_json->>'allow_local_provider_egress'='true' OR deep_original_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END)='external_provider_allowed' AND deep_original_source.consent_json->>'allow_external_model_egress'='true' AND NOT EXISTS(SELECT 1 FROM settings egress_setting WHERE egress_setting.scope_type='space' AND egress_setting.scope_id=deep_original_source.space_id AND egress_setting.settings_key='retrieval.space.settings' AND egress_setting.settings_json->>'external_egress_enabled'='false')))))
    ))
    AND (made.metadata_json->'deep_read'->'following' IS NULL OR made.metadata_json->'deep_read'->'following'='null'::jsonb OR EXISTS(
      SELECT 1 FROM source_goals deep_goal JOIN source_goal_versions deep_version ON deep_version.space_id=deep_goal.space_id AND deep_version.goal_id=deep_goal.id AND deep_version.id=made.metadata_json->'deep_read'->'following'->>'version_id'
      WHERE deep_goal.space_id=made.space_id AND deep_goal.project_id=made.project_id AND deep_goal.status<>'deleted' AND deep_goal.id=made.metadata_json->'deep_read'->'following'->>'goal_id'
      AND EXISTS(SELECT 1 FROM source_connections deep_following_source WHERE deep_following_source.space_id=made.space_id AND deep_following_source.id=made.metadata_json->'deep_read'->'following'->>'connection_id'
       AND EXISTS (SELECT 1 FROM access_consented_connection(viewer, deep_following_source.space_id, deep_following_source.id, made.created_at, false)) AND (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = deep_following_source.space_id)
    AND ((deep_following_source.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = deep_following_source.project_id AND read_project.space_id = deep_following_source.space_id)))
    
    
    
    AND deep_following_source.visibility IN ('private', 'space_shared', 'selected_users')
    AND deep_following_source.access_level IN ('full', 'summary')
    AND (
      deep_following_source.owner_user_id = viewer
      OR (true AND (
        (deep_following_source.visibility = 'space_shared' AND deep_following_source.access_level = 'full')
        OR (deep_following_source.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_connection') held
    WHERE held.space_id = deep_following_source.space_id AND held.resource_id = deep_following_source.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
       AND (deep_following_source.capture_policy<>'reference_only' AND deep_following_source.policy_json->>'retention_policy' IN ('full_text','full_snapshot','archived')) AND (made.metadata_json->>'reading_analysis_destination'='internal_process' OR (made.metadata_json->>'reading_analysis_destination'='local_provider' AND COALESCE(deep_following_source.policy_json->>'source_egress_class',CASE WHEN deep_following_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (deep_following_source.consent_json->>'allow_local_provider_egress'='true' OR deep_following_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END) IN ('local_provider_allowed','external_provider_allowed') AND (deep_following_source.consent_json->>'allow_local_provider_egress'='true' OR deep_following_source.consent_json->>'allow_external_model_egress'='true')) OR (made.metadata_json->>'reading_analysis_destination'='external_provider' AND COALESCE(deep_following_source.policy_json->>'source_egress_class',CASE WHEN deep_following_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (deep_following_source.consent_json->>'allow_local_provider_egress'='true' OR deep_following_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END)='external_provider_allowed' AND deep_following_source.consent_json->>'allow_external_model_egress'='true' AND NOT EXISTS(SELECT 1 FROM settings egress_setting WHERE egress_setting.scope_type='space' AND egress_setting.scope_id=deep_following_source.space_id AND egress_setting.settings_key='retrieval.space.settings' AND egress_setting.settings_json->>'external_egress_enabled'='false'))))

    ))
  )) AND (made.metadata_json->>'reading_role' IS DISTINCT FROM 'analysis' OR NOT EXISTS (
    SELECT 1 FROM source_connections analysis_source
    WHERE analysis_source.space_id=made.space_id AND analysis_source.id IN (
      SELECT parent_item.connection_id FROM source_snapshots parent_snapshot JOIN source_items parent_item ON parent_item.id=parent_snapshot.source_item_id AND parent_item.space_id=parent_snapshot.space_id WHERE parent_snapshot.artifact_id=made.id AND parent_snapshot.space_id=made.space_id
      UNION SELECT NULLIF(made.metadata_json->'deep_read'->'following'->>'connection_id','')
      UNION SELECT dependency.connection_id FROM jsonb_array_elements(CASE WHEN jsonb_typeof(made.metadata_json->'reading_history_refs')='array' THEN made.metadata_json->'reading_history_refs' ELSE '[]'::jsonb END) ref JOIN source_items dependency ON dependency.id=ref->>'item_id' AND dependency.space_id=made.space_id
    ) AND NOT COALESCE((
      (analysis_source.capture_policy<>'reference_only' AND analysis_source.policy_json->>'retention_policy' IN ('full_text','full_snapshot','archived'))
      AND (made.metadata_json->>'reading_analysis_destination'='internal_process' OR (made.metadata_json->>'reading_analysis_destination'='local_provider' AND COALESCE(analysis_source.policy_json->>'source_egress_class',CASE WHEN analysis_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (analysis_source.consent_json->>'allow_local_provider_egress'='true' OR analysis_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END) IN ('local_provider_allowed','external_provider_allowed') AND (analysis_source.consent_json->>'allow_local_provider_egress'='true' OR analysis_source.consent_json->>'allow_external_model_egress'='true')) OR (made.metadata_json->>'reading_analysis_destination'='external_provider' AND COALESCE(analysis_source.policy_json->>'source_egress_class',CASE WHEN analysis_source.consent_json->>'allow_external_model_egress'='true' THEN 'external_provider_allowed' WHEN (analysis_source.consent_json->>'allow_local_provider_egress'='true' OR analysis_source.consent_json->>'allow_external_model_egress'='true') THEN 'local_provider_allowed' ELSE 'internal_only' END)='external_provider_allowed' AND analysis_source.consent_json->>'allow_external_model_egress'='true' AND NOT EXISTS(SELECT 1 FROM settings egress_setting WHERE egress_setting.scope_type='space' AND egress_setting.scope_id=analysis_source.space_id AND egress_setting.settings_key='retrieval.space.settings' AND egress_setting.settings_json->>'external_egress_enabled'='false')))
    ),false)
  )) AND NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(made.metadata_json->'reading_history_refs')='array' THEN made.metadata_json->'reading_history_refs' ELSE '[]'::jsonb END) history_ref
    LEFT JOIN source_items history_item ON history_item.space_id=made.space_id AND history_item.id=history_ref->>'item_id' AND history_item.deleted_at IS NULL
    LEFT JOIN source_connections history_connection ON history_connection.space_id=history_item.space_id AND history_connection.id=history_item.connection_id
    LEFT JOIN artifacts history_artifact ON history_artifact.space_id=made.space_id AND history_artifact.id=history_ref->>'artifact_id'
    LEFT JOIN source_snapshots history_snapshot ON history_snapshot.space_id=made.space_id AND history_snapshot.id=history_ref->>'snapshot_id'
    WHERE history_item.id IS NULL OR history_artifact.id IS NULL
      OR (history_item.connection_id IS NOT NULL AND (history_connection.id IS NULL OR NOT COALESCE((history_connection.capture_policy<>'reference_only' AND history_connection.policy_json->>'retention_policy' IN ('full_text','full_snapshot','archived')),false)))
      OR (history_ref->>'snapshot_id' IS NOT NULL AND (history_snapshot.id IS NULL OR NOT COALESCE((
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = history_snapshot.space_id)
    AND ((history_snapshot.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = history_snapshot.project_id AND read_project.space_id = history_snapshot.space_id)))
    
    
    
    AND history_snapshot.visibility IN ('private', 'space_shared', 'selected_users')
    AND history_snapshot.access_level IN ('full', 'summary')
    AND (
      history_snapshot.owner_user_id = viewer
      OR (true AND (
        (history_snapshot.visibility = 'space_shared' AND history_snapshot.access_level = 'full')
        OR (history_snapshot.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_snapshot') held
    WHERE held.space_id = history_snapshot.space_id AND held.resource_id = history_snapshot.id AND held.access_level = 'full'))
        OR false
      ))
    )
  ),false)))
      OR NOT COALESCE((
      (
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = history_item.space_id)
    AND ((history_item.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = history_item.project_id AND read_project.space_id = history_item.space_id)))
    
    
    
    AND history_item.visibility IN ('private', 'space_shared', 'selected_users')
    AND history_item.access_level IN ('full', 'summary')
    AND (
      history_item.owner_user_id = viewer
      OR (true AND (
        (history_item.visibility = 'space_shared' AND history_item.access_level = 'full')
        OR (history_item.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'source_item') held
    WHERE held.space_id = history_item.space_id AND held.resource_id = history_item.id AND held.access_level = 'full'))
        OR false
      ))
    )
  )
      AND (history_item.connection_id IS NULL
      OR EXISTS (SELECT 1 FROM access_item_connection(viewer, history_item.space_id, history_item.connection_id, history_item.first_seen_at, false)))
    ),false)
      OR NOT COALESCE((
    EXISTS (SELECT 1 FROM access_spaces(viewer) joined WHERE joined.space_id = history_artifact.space_id)
    AND ((history_artifact.artifact_type <> 'project_document'
      OR (EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = history_artifact.project_id AND read_project.space_id = history_artifact.space_id)
        AND (history_artifact.file_version_id IS NULL OR EXISTS (
  SELECT 1 FROM file_uses shown_use JOIN file_versions shown_version ON shown_version.file_id=shown_use.file_id AND shown_version.ordinal>=shown_use.first_ordinal
   WHERE shown_use.artifact_id=history_artifact.id AND shown_use.removed_at IS NULL AND shown_version.id=history_artifact.file_version_id)))) AND (history_artifact.project_id IS NULL OR EXISTS (SELECT 1 FROM access_projects(viewer) read_project
    WHERE read_project.project_id = history_artifact.project_id AND read_project.space_id = history_artifact.space_id)) AND (history_artifact.project_folder_id IS NULL OR EXISTS (SELECT 1 FROM project_folders read_folder
    JOIN access_projects(viewer) folder_project ON folder_project.space_id = read_folder.space_id AND folder_project.project_id = read_folder.project_id
    WHERE read_folder.id = history_artifact.project_folder_id AND read_folder.space_id = history_artifact.space_id)))
    
    
    AND NOT EXISTS(SELECT 1 FROM (SELECT operation_id FROM access_research_origins(history_artifact.id,history_artifact.space_id,history_artifact.run_id) OFFSET 0) produced WHERE NOT access_research_outputs(viewer,produced.operation_id,false))
    AND history_artifact.visibility IN ('private', 'space_shared', 'selected_users')
    AND history_artifact.access_level IN ('full', 'summary')
    AND (
      history_artifact.owner_user_id = viewer
      OR (true AND (
        (history_artifact.visibility = 'space_shared' AND history_artifact.access_level = 'full')
        OR (history_artifact.visibility IN ('space_shared', 'selected_users') AND EXISTS (SELECT 1 FROM access_grants(viewer, 'artifact') held
    WHERE held.space_id = history_artifact.space_id AND held.resource_id = history_artifact.id AND held.access_level = 'full'))
        OR false
      ))
    )
  ),false)
      OR NOT COALESCE(NOT EXISTS (SELECT 1 FROM runs room_read_run
    CROSS JOIN LATERAL access_refusing_room(viewer, room_read_run.space_id, room_read_run.run_group_id, room_read_run.session_id)
    WHERE room_read_run.id = history_artifact.run_id AND room_read_run.space_id = history_artifact.space_id),false)
      OR COALESCE((SELECT min(access_pdf_text_level(viewer,text_version.id,false)) FROM source_snapshots text_version
    WHERE text_version.space_id=history_artifact.space_id AND text_version.artifact_id=history_artifact.id AND text_version.snapshot_type='extracted'), 2)<2
  )) FROM artifacts made WHERE made.id = of_artifact);
END
$$;


RESET search_path;

ALTER TABLE "note_collections" ADD COLUMN "home_note_id" varchar(36);--> statement-breakpoint
ALTER TABLE "note_collections" ADD CONSTRAINT "note_collections_home_note_delete_fkey" FOREIGN KEY ("home_note_id") REFERENCES "public"."notes"("object_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_collections" ADD CONSTRAINT "note_collections_home_note_id_space_id_fkey" FOREIGN KEY ("home_note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ix_note_collections_home_note_id" ON "note_collections" USING btree ("home_note_id") WHERE (home_note_id IS NOT NULL);

RESET search_path;

CREATE TABLE "project_work_doc_changes" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"note_id" varchar(36),
	"action" varchar(24) NOT NULL,
	"detail_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" text,
	"actor_user_id" varchar(36),
	"run_id" varchar(36),
	"request_key" varchar(64),
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_project_work_doc_changes_action" CHECK (action IN ('write','rename','merge','split','deprecate','open_directory','move'))
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_collections" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"name" varchar(40) NOT NULL,
	"goal" text NOT NULL,
	"acceptance" text NOT NULL,
	"folder_id" varchar(36),
	"groups_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"evidence_json" jsonb,
	"created_by_user_id" varchar(36),
	"created_by_run_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_project_work_doc_collections_groups_array" CHECK (jsonb_typeof(groups_json) = 'array')
);
--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" DROP CONSTRAINT "ck_project_work_doc_entries_status";--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" DROP CONSTRAINT "ck_project_work_doc_jobs_trigger";--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD COLUMN "collection_id" varchar(36);--> statement-breakpoint
ALTER TABLE "project_work_doc_settings" ADD COLUMN "upkeep_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_work_doc_changes" ADD CONSTRAINT "project_work_doc_changes_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_changes" ADD CONSTRAINT "project_work_doc_changes_actor_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_collections" ADD CONSTRAINT "project_work_doc_collections_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_collections" ADD CONSTRAINT "project_work_doc_collections_created_by_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_changes_project" ON "project_work_doc_changes" USING btree ("space_id","project_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_changes_request" ON "project_work_doc_changes" USING btree ("space_id","project_id","request_key") WHERE request_key IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_collections_name" ON "project_work_doc_collections" USING btree ("space_id","project_id","name");--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD CONSTRAINT "project_work_doc_documents_collection_fkey" FOREIGN KEY ("collection_id") REFERENCES "public"."project_work_doc_collections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD CONSTRAINT "ck_project_work_doc_entries_status" CHECK (status IN ('pending','claimed','applied','needs_review','unplaced','discarded'));--> statement-breakpoint
ALTER TABLE "project_work_doc_jobs" ADD CONSTRAINT "ck_project_work_doc_jobs_trigger" CHECK (trigger IN ('key_change','manual','backfill','follow_up','upkeep'));

RESET search_path;

CREATE TABLE "project_confidential_marks" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"session_id" varchar(36) NOT NULL,
	"message_id" varchar(36),
	"excerpt" text,
	"mail_message_id" varchar(64),
	"created_by_run_id" varchar(36),
	"created_at" timestamp with time zone NOT NULL,
	"lifted_at" timestamp with time zone,
	CONSTRAINT "ck_project_confidential_marks_kind" CHECK ((kind = 'conversation' AND message_id IS NULL AND excerpt IS NULL AND mail_message_id IS NULL)
		OR (kind = 'message' AND message_id IS NOT NULL AND excerpt IS NULL AND mail_message_id IS NULL)
		OR (kind = 'excerpt' AND message_id IS NOT NULL AND excerpt IS NOT NULL AND mail_message_id IS NULL)
		OR (kind = 'mail' AND mail_message_id IS NOT NULL AND message_id IS NULL AND excerpt IS NULL))
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_deliveries" (
	"run_id" varchar(36) NOT NULL,
	"resource_type" varchar(16) NOT NULL,
	"resource_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"delivered_at" timestamp with time zone NOT NULL,
	CONSTRAINT "project_work_doc_deliveries_pkey" PRIMARY KEY("run_id","resource_type","resource_id"),
	CONSTRAINT "ck_project_work_doc_deliveries_type" CHECK (resource_type IN ('note','entry'))
);
--> statement-breakpoint
CREATE TABLE "project_work_doc_sources" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"connection_id" varchar(36),
	"grant_id" varchar(36),
	"navigation" boolean DEFAULT false NOT NULL,
	"previous_visibility" varchar(16) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"released_by_user_id" varchar(36),
	CONSTRAINT "ck_project_work_doc_sources_kind" CHECK (kind IN ('mail','private'))
);
--> statement-breakpoint
ALTER TABLE "authorization_requests" DROP CONSTRAINT "ck_authorization_requests_consent_binding";--> statement-breakpoint
ALTER TABLE "plugin_data_grants" DROP CONSTRAINT "ck_plugin_data_grants_shape";--> statement-breakpoint
ALTER TABLE "gmail_connections" ADD COLUMN "agent_read_enabled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_work_doc_backfills" ADD COLUMN "only_sessions_json" jsonb;--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD COLUMN "restriction" varchar(32);--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD COLUMN "held_sources_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "project_confidential_marks" ADD CONSTRAINT "project_confidential_marks_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_confidential_marks" ADD CONSTRAINT "project_confidential_marks_session_fkey" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_confidential_marks" ADD CONSTRAINT "project_confidential_marks_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_deliveries" ADD CONSTRAINT "project_work_doc_deliveries_run_fkey" FOREIGN KEY ("run_id","space_id") REFERENCES "public"."runs"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD CONSTRAINT "project_work_doc_sources_note_fkey" FOREIGN KEY ("note_id","space_id") REFERENCES "public"."notes"("object_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD CONSTRAINT "project_work_doc_sources_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD CONSTRAINT "project_work_doc_sources_owner_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD CONSTRAINT "project_work_doc_sources_released_by_fkey" FOREIGN KEY ("released_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_project_confidential_marks_session" ON "project_confidential_marks" USING btree ("space_id","session_id") WHERE lifted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_project_confidential_marks_owner" ON "project_confidential_marks" USING btree ("space_id","project_id","owner_user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_confidential_marks_live" ON "project_confidential_marks" USING btree ("session_id","owner_user_id","kind",COALESCE("message_id", ''),COALESCE("mail_message_id", ''),md5(COALESCE("excerpt", ''))) WHERE lifted_at IS NULL;--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_deliveries_resource" ON "project_work_doc_deliveries" USING btree ("resource_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_work_doc_sources" ON "project_work_doc_sources" USING btree ("note_id","owner_user_id","kind",COALESCE("connection_id", ''));--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_sources_held" ON "project_work_doc_sources" USING btree ("space_id","project_id","owner_user_id") WHERE released_at IS NULL;--> statement-breakpoint
ALTER TABLE "authorization_requests" ADD CONSTRAINT "ck_authorization_requests_consent_binding" CHECK (("authorization_requests"."consent_owner_user_id" IS NULL AND "authorization_requests"."consent_project_id" IS NULL AND "authorization_requests"."consent_connection_id" IS NULL AND "authorization_requests"."consent_connection_generation" IS NULL AND "authorization_requests"."consent_purpose" IS NULL)
    OR ("authorization_requests"."request_kind" = 'plugin_data' AND "authorization_requests"."consent_owner_user_id" IS NOT NULL AND "authorization_requests"."consent_owner_user_id" = "authorization_requests"."instructed_by_user_id"
      AND "authorization_requests"."consent_project_id" IS NOT NULL AND "authorization_requests"."consent_connection_id" IS NOT NULL AND "authorization_requests"."consent_connection_generation" IS NOT NULL
      AND "authorization_requests"."consent_connection_generation" >= 1 AND "authorization_requests"."consent_purpose" IS NOT NULL AND "authorization_requests"."consent_purpose" IN ('on_demand_read', 'project_results')));--> statement-breakpoint
ALTER TABLE "plugin_data_grants" ADD CONSTRAINT "ck_plugin_data_grants_shape" CHECK ((data_class = 'personal' AND scope = 'space' AND data_owner_user_id IS NULL AND target_run_id IS NULL)
		OR (data_class = 'sensitive' AND data_owner_user_id IS NOT NULL AND data_owner_user_id = granted_by_user_id AND expires_at IS NOT NULL
			AND ((scope = 'run' AND target_run_id IS NOT NULL) OR (scope = 'background' AND target_run_id IS NULL AND toolset = 'read')))
		OR (data_class = 'sensitive' AND scope = 'project' AND data_owner_user_id IS NOT NULL AND data_owner_user_id = granted_by_user_id AND toolset = 'read'
			AND target_run_id IS NULL AND expires_at IS NULL AND plugin_id LIKE 'core:%' AND project_id IS NOT NULL AND connection_id IS NOT NULL
			AND connection_generation IS NOT NULL AND connection_generation >= 1 AND purpose IS NOT NULL AND purpose IN ('on_demand_read', 'owner_only_read', 'project_results', 'daily_digest', 'rule_digest', 'application_update')));--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD CONSTRAINT "ck_project_work_doc_entries_restriction" CHECK (restriction IS NULL OR restriction IN ('mail_not_shared','private_source','confidential','source_unresolved','conversation_audience'));--> statement-breakpoint
ALTER TABLE "project_work_doc_entries" ADD CONSTRAINT "ck_project_work_doc_entries_held_sources" CHECK (jsonb_typeof(held_sources_json) = 'array');

RESET search_path;

ALTER TABLE "project_work_doc_changes" DROP CONSTRAINT "ck_project_work_doc_changes_action";--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" DROP COLUMN "navigation";--> statement-breakpoint
ALTER TABLE "project_work_doc_changes" ADD CONSTRAINT "ck_project_work_doc_changes_action" CHECK (action IN ('write','rename','merge','split','deprecate','open_directory','move','withdraw'));

RESET search_path;

ALTER TABLE "project_work_doc_sources" DROP CONSTRAINT "project_work_doc_sources_note_fkey";
--> statement-breakpoint
ALTER TABLE "project_work_doc_documents" ADD COLUMN "superseded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD COLUMN "collection_id" varchar(36);--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD COLUMN "slot_code" varchar(8);--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD COLUMN "group_number" integer;--> statement-breakpoint
ALTER TABLE "project_work_doc_sources" ADD CONSTRAINT "project_work_doc_sources_collection_fkey" FOREIGN KEY ("collection_id") REFERENCES "public"."project_work_doc_collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_project_work_doc_sources_place" ON "project_work_doc_sources" USING btree ("space_id","project_id","collection_id");--> statement-breakpoint
-- Where each held document stood. A deprecated one keeps the number and the group it was taken from.
UPDATE project_work_doc_sources s
   SET collection_id = d.collection_id,
       slot_code = COALESCE(was.slot, d.slot_code),
       group_number = COALESCE(d.group_number, was.group_number)
  FROM project_work_doc_documents d
  LEFT JOIN LATERAL (
    SELECT c.detail_json->>'slot' AS slot, (c.detail_json->>'group')::int AS group_number FROM project_work_doc_changes c
     WHERE d.status = 'deprecated' AND c.space_id = d.space_id AND c.note_id = d.note_id AND c.action = 'deprecate' ORDER BY c.created_at DESC LIMIT 1
  ) was ON true
 WHERE d.note_id = s.note_id AND d.space_id = s.space_id;
--> statement-breakpoint
-- Until now a source went with its document, so what was deleted for good left no trace of having been held. A directory
-- whose 00 is gone may have been one person's: nothing shows it was not, so it stays theirs until they release it. The
-- row stands for the 00 that is gone. A directory that has its 00, in the trash included, goes by that one.
INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, collection_id, slot_code, owner_user_id, kind, previous_visibility, created_at)
SELECT gen_random_uuid()::text, c.space_id, c.project_id, gen_random_uuid()::text, c.id, '00', whose.id, 'private', 'space_shared', clock_timestamp()
  FROM project_work_doc_collections c
  JOIN projects p ON p.id = c.project_id AND p.space_id = c.space_id
  JOIN users whose ON whose.id = COALESCE(
    (SELECT s.owner_user_id FROM project_work_doc_sources s WHERE s.space_id = c.space_id AND s.collection_id = c.id ORDER BY s.released_at IS NOT NULL, s.created_at, s.id LIMIT 1),
    (SELECT u.id FROM jsonb_array_elements(c.groups_json) g JOIN users u ON u.id = COALESCE(g->>'held_by', g->'closing'->>'held_by') LIMIT 1),
    c.created_by_user_id,
    (SELECT u.id FROM runs r JOIN users u ON u.id = r.instructed_by_user_id WHERE r.id = c.created_by_run_id AND r.space_id = c.space_id),
    p.owner_user_id,
    (SELECT m.user_id FROM space_memberships m WHERE m.space_id = c.space_id AND m.role = 'owner' ORDER BY m.created_at LIMIT 1))
 WHERE NOT EXISTS (SELECT 1 FROM project_work_doc_documents d WHERE d.space_id = c.space_id AND d.collection_id = c.id AND d.slot_code = '00' AND d.status = 'active');
--> statement-breakpoint
-- The same for a group whose title or grounds are kept: which of its documents were deleted before is not known, so
-- releasing the ones that are left does not tell it. Its owner's release of all they hold does.
INSERT INTO project_work_doc_sources (id, space_id, project_id, note_id, collection_id, group_number, owner_user_id, kind, previous_visibility, created_at)
SELECT gen_random_uuid()::text, kept.space_id, kept.project_id, gen_random_uuid()::text, kept.collection_id, kept.number, u.id, 'private', 'space_shared', clock_timestamp()
  FROM (
    SELECT DISTINCT sets.space_id, sets.project_id, sets.collection_id, (g->>'number')::int AS number, owner.id AS owner_id
      FROM (SELECT space_id, project_id, NULL::varchar AS collection_id, groups_json FROM project_work_doc_settings
            UNION ALL SELECT space_id, project_id, id, groups_json FROM project_work_doc_collections) sets
      CROSS JOIN LATERAL jsonb_array_elements(sets.groups_json) g
      CROSS JOIN LATERAL (VALUES (g->>'held_by'), (g->'closing'->>'held_by')) owner(id)
     WHERE owner.id IS NOT NULL
  ) kept JOIN users u ON u.id = kept.owner_id;
--> statement-breakpoint
-- A 00, another required document or a lead that is or was one person's, beside the one everybody was given instead:
-- the latter has the place (`settlePlaces`, places.ts). Two that were never kept to anybody are left as they are.
UPDATE project_work_doc_documents d SET superseded_at = clock_timestamp()
 WHERE d.status = 'active' AND (d.slot_code IN ('00','01','02','90') OR d.slot_code = d.group_number::text || '0')
   AND EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.space_id = d.space_id AND s.note_id = d.note_id)
   AND EXISTS (
     SELECT 1 FROM project_work_doc_documents o
       JOIN notes n ON n.object_id = o.note_id AND n.space_id = o.space_id AND n.status = 'active'
       JOIN space_objects so ON so.id = o.note_id AND so.space_id = o.space_id AND so.deleted_at IS NULL AND so.primary_project_id = o.project_id
      WHERE o.space_id = d.space_id AND o.project_id = d.project_id AND o.collection_id IS NOT DISTINCT FROM d.collection_id AND o.slot_code = d.slot_code
        AND o.status = 'active' AND o.note_id <> d.note_id
        AND NOT EXISTS (SELECT 1 FROM project_work_doc_sources s WHERE s.space_id = o.space_id AND s.note_id = o.note_id));


RESET search_path;
