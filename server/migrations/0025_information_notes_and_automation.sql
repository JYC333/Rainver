-- rainver:maintenance
ALTER TABLE "gmail_digest_mail_items" ADD COLUMN "processing_results" jsonb DEFAULT '{}'::jsonb NOT NULL;

RESET search_path;

CREATE TABLE "note_organizers" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"state" jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN "status_before_trash" varchar(32);--> statement-breakpoint
ALTER TABLE "note_organizers" ADD CONSTRAINT "note_organizers_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

CREATE INDEX "ix_notes_citation_candidates" ON "notes" USING gin (regexp_split_to_array(
		jsonb_path_query_array(content_json, '$.**.attrs.noteId')::text || ' ' ||
		regexp_replace(jsonb_path_query_array(content_json, '$.**.attrs.href')::text, '%+', ' encoded_url ', 'g'),
		'[^a-zA-Z0-9_-]+|[a-zA-Z0-9_-]{37,}'));

RESET search_path;

CREATE TABLE "personal_conversation_sends" (
	"space_id" varchar(36) NOT NULL,
	"session_id" varchar(36) NOT NULL,
	"request_id" varchar(36) NOT NULL,
	"position" integer NOT NULL,
	"digest" text NOT NULL,
	"target_id" varchar(36) NOT NULL,
	"run_id" varchar(36),
	"status" text NOT NULL,
	"content" text,
	"created_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "ck_personal_send_status" CHECK (status IN ('queued','sent','changed','failed','withdrawn'))
);
--> statement-breakpoint
ALTER TABLE "personal_conversation_sends" ADD CONSTRAINT "personal_conversation_sends_session_id_space_id_sessions_id_space_id_fk" FOREIGN KEY ("session_id","space_id") REFERENCES "public"."sessions"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_personal_send_request" ON "personal_conversation_sends" USING btree ("session_id","request_id","position");--> statement-breakpoint
CREATE INDEX "ix_personal_send_queue" ON "personal_conversation_sends" USING btree ("session_id","status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_personal_send_run" ON "personal_conversation_sends" USING btree ("run_id");

RESET search_path;

CREATE TABLE "private_thread_state" (
	"session_id" varchar(36) PRIMARY KEY NOT NULL,
	"source_id" varchar(36),
	"project_id" varchar(36),
	"preview_id" varchar(36),
	"preview_digest" varchar(64),
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "private_thread_state" ADD CONSTRAINT "private_thread_state_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_thread_state" ADD CONSTRAINT "private_thread_state_source_id_sessions_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "private_thread_state" ADD CONSTRAINT "private_thread_state_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "private_thread_state_project" ON "private_thread_state" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "private_thread_state_source" ON "private_thread_state" USING btree ("source_id");

RESET search_path;

ALTER TABLE "agents" ADD COLUMN "note_access" varchar(12);--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "note_folder_id" varchar(36);--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "note_grant_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "agents" ADD CONSTRAINT "ck_agents_note_access" CHECK (note_access IN ('off', 'read', 'write'));--> statement-breakpoint
UPDATE agents a SET note_access='write' WHERE a.note_access IS NULL AND a.agent_kind='standard' AND a.visibility='private' AND a.access_project_id IS NULL AND a.project_id IS NULL AND a.owner_user_id IS NOT NULL AND (a.source_role_id IS NULL OR position('.' in a.source_role_id)=0) AND EXISTS (SELECT 1 FROM spaces s WHERE s.id=a.space_id AND s.type='personal' AND s.created_by_user_id=a.owner_user_id);


RESET search_path;

-- rainver:maintenance
CREATE TABLE "browser_grants" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"host_id" varchar(36) NOT NULL,
	"agent_id" varchar(36) NOT NULL,
	"task_key" varchar(36) NOT NULL,
	"settings" jsonb NOT NULL,
	"paused" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "browser_grants_user_id_agent_id_task_key_unique" UNIQUE("user_id","agent_id","task_key")
);
--> statement-breakpoint
DROP TABLE "browser_connectors";--> statement-breakpoint
ALTER TABLE "browser_grants" ADD CONSTRAINT "browser_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

ALTER TABLE "browser_grants" ADD COLUMN "control_revision" integer DEFAULT 0 NOT NULL;

RESET search_path;

CREATE TABLE "note_offline_bases" (
	"note_id" varchar(36) NOT NULL,
	"version" integer NOT NULL,
	"generation" text NOT NULL,
	"state" "bytea" NOT NULL,
	CONSTRAINT "note_offline_bases_note_id_version_unique" UNIQUE("note_id","version")
);
--> statement-breakpoint
CREATE TABLE "note_offline_receipts" (
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"operation" text NOT NULL,
	"note_id" varchar(36) NOT NULL,
	"digest" text NOT NULL,
	"filename" text,
	"attachment" "bytea",
	CONSTRAINT "note_offline_receipts_user_id_space_id_operation_unique" UNIQUE("user_id","space_id","operation")
);
--> statement-breakpoint
ALTER TABLE "note_offline_bases" ADD CONSTRAINT "note_offline_bases_note_id_notes_object_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("object_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "note_offline_receipts" ADD CONSTRAINT "note_offline_receipts_note_id_notes_object_id_fk" FOREIGN KEY ("note_id") REFERENCES "public"."notes"("object_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_note_offline_files" ON "note_offline_receipts" USING btree ("note_id");

RESET search_path;

CREATE TABLE "note_offline_identities" (
	"digest" text PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "note_offline_identities" ADD CONSTRAINT "note_offline_identities_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

CREATE TABLE "gmail_monitoring_incidents" (
	"subject_id" varchar(36) PRIMARY KEY NOT NULL,
	"gmail_connection_id" varchar(36) NOT NULL,
	"digest_id" varchar(36),
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"code" varchar(64) NOT NULL,
	"problem_open" boolean NOT NULL,
	"first_seen_at" timestamp with time zone NOT NULL,
	"alerted_at" timestamp with time zone,
	"alerted_code" varchar(64),
	"last_alert_at" timestamp with time zone,
	"healthy_since" timestamp with time zone,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_gmail_monitoring_incidents_code" CHECK (code ~ '^gmail_[a-z_]{1,58}$'),
	CONSTRAINT "ck_gmail_monitoring_incidents_alerted" CHECK ((alerted_code IS NULL) = (last_alert_at IS NULL) AND (alerted_at IS NULL OR last_alert_at IS NOT NULL)),
	CONSTRAINT "ck_gmail_monitoring_incidents_subject" CHECK (subject_id = COALESCE(digest_id, gmail_connection_id))
);
--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "push_unconfirmed_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "monitoring_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_monitoring_incidents" ADD CONSTRAINT "gmail_monitoring_incidents_connection_fkey" FOREIGN KEY ("gmail_connection_id","space_id","owner_user_id") REFERENCES "public"."gmail_connections"("id","space_id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gmail_monitoring_incidents" ADD CONSTRAINT "gmail_monitoring_incidents_digest_id_fkey" FOREIGN KEY ("digest_id") REFERENCES "public"."gmail_digests"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_gmail_monitoring_incidents_connection" ON "gmail_monitoring_incidents" USING btree ("gmail_connection_id");--> statement-breakpoint
-- Cursors written under the former rules may sit up to six hours ahead of their next check, and a recorded push or watch
-- proves nothing about delivery under the new ones. Every mailbox is checked again on the next heartbeat, requests its
-- watch anew and waits for that watch's own push. A Google or quota retry time is kept; another failure's floor is
-- shortened to the new longest backoff.
UPDATE "gmail_mailbox_sync_states" SET
	"next_poll_at" = LEAST("next_poll_at", now()),
	"retry_not_before" = CASE WHEN "retry_not_before" IS NULL OR "last_error_code" IN ('gmail_rate_limited', 'gmail_quota_exhausted') THEN "retry_not_before"
		ELSE LEAST("retry_not_before", now() + interval '30 minutes') END,
	"watch_checked_at" = NULL,
	"last_push_at" = NULL,
	"monitoring_since" = now();--> statement-breakpoint
-- An automation still holding the former ten-minute wait after a round starts with the new one-minute wait.
UPDATE "gmail_digests" SET "next_run_at" = LEAST("next_run_at", now() + interval '1 minute')
	WHERE "kind" = 'application' AND "status" = 'active' AND "next_run_at" IS NOT NULL;


RESET search_path;

ALTER TABLE "gmail_digests" ADD COLUMN "mail_recovery_message_ids" jsonb;--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "last_push_published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "quota_hold" varchar(16);--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "scan_history_id" varchar(32);--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD COLUMN "scan_message_ids" jsonb;--> statement-breakpoint
ALTER TABLE "gmail_monitoring_incidents" ADD COLUMN "notice_code" varchar(64);--> statement-breakpoint
-- Every notice written so far is about the problem last announced.
UPDATE "gmail_monitoring_incidents" SET "notice_code" = "alerted_code";--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD CONSTRAINT "ck_gmail_mailbox_sync_quota_hold" CHECK (quota_hold IS NULL OR quota_hold IN ('day', 'cooldown'));--> statement-breakpoint
ALTER TABLE "gmail_mailbox_sync_states" ADD CONSTRAINT "ck_gmail_mailbox_sync_scan" CHECK ((scan_history_id IS NULL AND scan_message_ids IS NULL) OR (state <> 'ok' AND scan_history_id ~ '^[0-9]{1,20}$' AND jsonb_typeof(scan_message_ids) = 'array'));--> statement-breakpoint
ALTER TABLE "gmail_monitoring_incidents" ADD CONSTRAINT "ck_gmail_monitoring_incidents_notice" CHECK (alerted_at IS NULL OR notice_code IS NOT NULL);

RESET search_path;

CREATE TABLE "gmail_connection_faults" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"gmail_connection_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"fault_class" varchar(32) NOT NULL,
	"code" varchar(64) NOT NULL,
	"source" varchar(16) NOT NULL,
	"first_at" timestamp with time zone NOT NULL,
	"last_at" timestamp with time zone NOT NULL,
	"occurrences" integer DEFAULT 1 NOT NULL,
	"impact" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolution" varchar(16),
	CONSTRAINT "ck_gmail_connection_faults_class" CHECK (fault_class IN ('authorization_revoked', 'scope_changed', 'configuration_unavailable', 'transient')),
	CONSTRAINT "ck_gmail_connection_faults_code" CHECK (code ~ '^gmail_[a-z_]{1,58}$'),
	CONSTRAINT "ck_gmail_connection_faults_source" CHECK (source IN ('token_refresh', 'mailbox_check')),
	CONSTRAINT "ck_gmail_connection_faults_occurrences" CHECK (occurrences >= 1),
	CONSTRAINT "ck_gmail_connection_faults_impact" CHECK (jsonb_typeof(impact) = 'object'),
	CONSTRAINT "ck_gmail_connection_faults_times" CHECK (last_at >= first_at AND (resolved_at IS NULL OR resolved_at >= first_at)),
	CONSTRAINT "ck_gmail_connection_faults_resolution" CHECK ((resolved_at IS NULL) = (resolution IS NULL) AND (resolution IS NULL OR resolution IN ('automatic', 'reconnected', 'disconnected')))
);
--> statement-breakpoint
ALTER TABLE "gmail_connections" DROP CONSTRAINT "ck_gmail_connections_error_class";--> statement-breakpoint
ALTER TABLE "gmail_connection_faults" ADD CONSTRAINT "gmail_connection_faults_connection_fkey" FOREIGN KEY ("gmail_connection_id","space_id","owner_user_id") REFERENCES "public"."gmail_connections"("id","space_id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_gmail_connection_faults_connection" ON "gmail_connection_faults" USING btree ("gmail_connection_id","first_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gmail_connection_faults_open" ON "gmail_connection_faults" USING btree ("gmail_connection_id","fault_class") WHERE resolved_at IS NULL;--> statement-breakpoint
ALTER TABLE "gmail_connections" ADD CONSTRAINT "ck_gmail_connections_error_class" CHECK (last_error_class IS NULL OR last_error_class IN ('transient', 'invalid_grant', 'scope', 'uncertain', 'configuration'));

RESET search_path;

CREATE TABLE "proposal_card_placements" (
	"proposal_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"run_id" varchar(36) NOT NULL,
	"tool_call_id" varchar(256),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "proposal_card_placements_pkey" PRIMARY KEY("proposal_id","run_id")
);
--> statement-breakpoint
ALTER TABLE "proposal_card_placements" ADD CONSTRAINT "proposal_card_placements_proposal_fkey" FOREIGN KEY ("proposal_id","space_id") REFERENCES "public"."proposals"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposal_card_placements" ADD CONSTRAINT "proposal_card_placements_run_fkey" FOREIGN KEY ("run_id","space_id") REFERENCES "public"."runs"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_proposal_card_placements_run" ON "proposal_card_placements" USING btree ("run_id");

RESET search_path;

-- Re-showing an owner-only proposal changes the presenting Run's read policy.
CREATE TRIGGER attention_source_insert AFTER INSERT ON public.proposal_card_placements
  REFERENCING NEW TABLE AS attention_changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_delete AFTER DELETE ON public.proposal_card_placements
  REFERENCING OLD TABLE AS attention_changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_update AFTER UPDATE ON public.proposal_card_placements
  REFERENCING OLD TABLE AS attention_previous_rows NEW TABLE AS attention_changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_truncate AFTER TRUNCATE ON public.proposal_card_placements
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();


RESET search_path;

CREATE TABLE "agent_attention_work_summaries" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"revision" varchar(64) NOT NULL,
	"read_at_us" bigint NOT NULL,
	"valid_until" timestamp with time zone NOT NULL,
	"summary" "bytea" NOT NULL
);
--> statement-breakpoint
ALTER TABLE "agent_attention_source_revisions" ADD COLUMN "previous_transaction_id" varchar(20);--> statement-breakpoint
ALTER TABLE "agent_attention_source_revisions" ADD COLUMN "changed_run_id" varchar(36);--> statement-breakpoint
ALTER TABLE "agent_attention_work_summaries" ADD CONSTRAINT "agent_attention_work_summaries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.rainver_attention_source_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  scopes text[];
  prefix text;
  source_column text;
  previous text := '';
  slot integer;
  stamp text;
  changed_run varchar(36);
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    scopes := ARRAY['global'];
  ELSIF TG_TABLE_NAME IN ('hosts','automation_runs') THEN
    -- These source rows have no Space ID. Host authority and automation link changes
    -- can affect workspace summaries or Run provenance across multiple Spaces.
    IF TG_LEVEL = 'STATEMENT' THEN
      IF NOT EXISTS (SELECT FROM attention_changed_rows) THEN RETURN NULL; END IF;
    END IF;
    scopes := ARRAY['global'];
  ELSIF TG_LEVEL = 'ROW' THEN
    -- The existing row triggers cover only Runs, attempts, selected job/event kinds
    -- and their relevant columns. A moved row affects both snapshots.
    CASE TG_OP
      WHEN 'INSERT' THEN scopes := ARRAY['space:' || NEW.space_id];
      WHEN 'DELETE' THEN scopes := ARRAY['space:' || OLD.space_id];
      WHEN 'UPDATE' THEN scopes := ARRAY['space:' || OLD.space_id, 'space:' || NEW.space_id];
    END CASE;
  ELSE
    -- Scope bulk writes over their transition rows, without querying parents. Read
    -- decisions belong to one viewer; a Space row carries the scoped ID in its key.
    prefix := CASE WHEN TG_TABLE_NAME='agent_attention_read_states' THEN 'user:' ELSE 'space:' END;
    source_column := CASE TG_TABLE_NAME WHEN 'spaces' THEN 'id'
      WHEN 'agent_attention_read_states' THEN 'user_id' ELSE 'space_id' END;
    IF TG_OP = 'UPDATE' THEN
      previous := format(' UNION ALL SELECT %I FROM attention_previous_rows',source_column);
    END IF;
    EXECUTE format('SELECT array_agg(DISTINCT $1 || changed.id)
      FROM (SELECT %I AS id FROM attention_changed_rows%s) changed',source_column,previous)
      INTO scopes USING prefix;
  END IF;
  IF scopes IS NULL OR cardinality(scopes)=0 THEN RETURN NULL; END IF;
  slot := public.rainver_projection_writer_slot();
  stamp := pg_current_xact_id()::text;
  -- Only progress on one existing Run can be refreshed locally. Everything
  -- else (including any unclassified trigger in the same transaction) wins
  -- over that hint. The regular revision still changes for older readers.
  IF TG_LEVEL='ROW' THEN
    IF TG_TABLE_NAME='runs' AND TG_ARGV[0]='progress' THEN
      changed_run := NEW.id;
    ELSIF TG_TABLE_NAME IN ('run_attempts','run_events') THEN
      CASE TG_OP
        WHEN 'INSERT' THEN changed_run := NEW.run_id;
        WHEN 'DELETE' THEN changed_run := OLD.run_id;
        WHEN 'UPDATE' THEN
          IF OLD.run_id=NEW.run_id AND OLD.space_id=NEW.space_id THEN changed_run := NEW.run_id; END IF;
      END CASE;
    END IF;
  END IF;
  INSERT INTO public.agent_attention_source_revisions AS revision (scope_key,backend_slot,transaction_id,changed_run_id)
    SELECT DISTINCT key,slot,stamp,changed_run FROM unnest(scopes) AS s(key)
    ON CONFLICT (scope_key,backend_slot) DO UPDATE SET
      previous_transaction_id=CASE WHEN revision.transaction_id<>excluded.transaction_id
        THEN revision.transaction_id ELSE revision.previous_transaction_id END,
      changed_run_id=CASE WHEN revision.transaction_id<>excluded.transaction_id
        THEN excluded.changed_run_id ELSE NULL END,
      transaction_id=excluded.transaction_id
    WHERE revision.transaction_id<>excluded.transaction_id
       OR (revision.changed_run_id IS NOT NULL AND revision.changed_run_id IS DISTINCT FROM excluded.changed_run_id);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
DROP TRIGGER attention_source_update ON public.runs;
--> statement-breakpoint
CREATE TRIGGER attention_source_update AFTER UPDATE OF id,space_id,execution_kind,agent_id,owner_user_id,instructed_by_user_id,project_id,session_id,parent_run_id,root_run_id,cause_run_id,delegation_id,trigger_origin,run_role,run_group_id,created_at,runtime_key,contract_snapshot_json,model_override_json,project_folder_id,visibility,access_level,permission_snapshot_json,context_taint_json
  ON public.runs FOR EACH ROW EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_run_progress AFTER UPDATE OF status,status_version,started_at,ended_at,error_json
  ON public.runs FOR EACH ROW EXECUTE FUNCTION public.rainver_attention_source_changed('progress');


RESET search_path;

CREATE TABLE "source_item_private_project_links" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"source_item_id" varchar(36) NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_source_item_private_project_links_user_item_project" UNIQUE("space_id","user_id","source_item_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "source_item_private_project_links" ADD CONSTRAINT "source_item_private_project_links_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_item_private_project_links" ADD CONSTRAINT "source_item_private_project_links_project_id_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_item_private_project_links" ADD CONSTRAINT "source_item_private_project_links_source_item_id_fkey" FOREIGN KEY ("source_item_id","space_id") REFERENCES "public"."source_items"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_item_private_project_links" ADD CONSTRAINT "source_item_private_project_links_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_source_item_private_project_links_project_user" ON "source_item_private_project_links" USING btree ("space_id","project_id","user_id");

RESET search_path;

ALTER TABLE "gmail_digests" DROP CONSTRAINT "ck_gmail_digests_local_time";--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_next_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_checked_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_last_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_last_found" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_partial" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_gmail_digests_catch_up_due" ON "gmail_digests" USING btree ("catch_up_next_at") WHERE catch_up_next_at IS NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_catch_up" CHECK ((catch_up_next_at IS NULL AND catch_up_started_at IS NULL) OR (kind = 'application' AND local_time IS NOT NULL));--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_catch_up_found" CHECK (catch_up_last_found >= 0);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_local_time" CHECK ((kind = 'daily' AND local_time IS NOT NULL AND time_zone IS NOT NULL AND local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') OR (kind = 'rule' AND local_time IS NULL AND time_zone IS NULL) OR (kind = 'application' AND (local_time IS NULL) = (time_zone IS NULL) AND (local_time IS NULL OR local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')));

RESET search_path;

ALTER TABLE "gmail_digests" ADD COLUMN "schedule_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_schedule_revision" CHECK (schedule_revision >= 0);

RESET search_path;

ALTER TABLE "gmail_digests" DROP CONSTRAINT "ck_gmail_digests_catch_up";--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "catch_up_schedule" jsonb;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_catch_up_schedule" CHECK (catch_up_schedule IS NULL OR (kind = 'application' AND local_time IS NULL AND time_zone IS NULL AND jsonb_typeof(catch_up_schedule) = 'object'));--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_catch_up" CHECK ((catch_up_next_at IS NULL AND catch_up_started_at IS NULL) OR (kind = 'application' AND (local_time IS NOT NULL OR catch_up_schedule IS NOT NULL)));

RESET search_path;

ALTER TABLE "gmail_digests" DROP CONSTRAINT "ck_gmail_digests_local_time";--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "delivery_schedule" jsonb;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "run_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_delivery_schedule" CHECK ((delivery_schedule IS NULL AND run_requested_at IS NULL) OR kind = 'daily');--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "ck_gmail_digests_local_time" CHECK ((kind = 'daily' AND time_zone IS NOT NULL AND ((local_time IS NOT NULL AND delivery_schedule IS NULL AND local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$') OR (local_time IS NULL AND jsonb_typeof(delivery_schedule) = 'object'))) OR (kind = 'rule' AND local_time IS NULL AND time_zone IS NULL) OR (kind = 'application' AND (local_time IS NULL) = (time_zone IS NULL) AND (local_time IS NULL OR local_time ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')));

RESET search_path;

CREATE TABLE "information_supply_grants" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"goal_id" varchar(36) NOT NULL,
	"target_project_id" varchar(36) NOT NULL,
	"conditions_json" jsonb NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "ck_information_supply_grants_status" CHECK (status IN ('active','revoked')),
	CONSTRAINT "ck_information_supply_grants_revoked" CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "information_topic_relations" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"kind" varchar(24) NOT NULL,
	"from_space_id" varchar(36) NOT NULL,
	"from_goal_id" varchar(36) NOT NULL,
	"to_space_id" varchar(36) NOT NULL,
	"to_goal_id" varchar(36) NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"reason" text,
	"created_by" varchar(16) NOT NULL,
	"created_run_id" varchar(36),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" varchar(16),
	CONSTRAINT "ck_information_topic_relations_kind" CHECK (kind IN ('related','subtopic','merged_into')),
	CONSTRAINT "ck_information_topic_relations_status" CHECK (status IN ('active','revoked')),
	CONSTRAINT "ck_information_topic_relations_actor" CHECK (created_by IN ('person','agent') AND (revoked_by IS NULL OR revoked_by IN ('person','agent'))),
	CONSTRAINT "ck_information_topic_relations_distinct" CHECK (from_goal_id <> to_goal_id),
	CONSTRAINT "ck_information_topic_relations_revoked" CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "information_supply_grants" ADD CONSTRAINT "information_supply_grants_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_supply_grants" ADD CONSTRAINT "information_supply_grants_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_supply_grants" ADD CONSTRAINT "information_supply_grants_goal_fkey" FOREIGN KEY ("space_id","goal_id") REFERENCES "public"."source_goals"("space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_supply_grants" ADD CONSTRAINT "information_supply_grants_project_fkey" FOREIGN KEY ("target_project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_topic_relations" ADD CONSTRAINT "information_topic_relations_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_topic_relations" ADD CONSTRAINT "information_topic_relations_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_topic_relations" ADD CONSTRAINT "information_topic_relations_from_goal_fkey" FOREIGN KEY ("from_space_id","from_goal_id") REFERENCES "public"."source_goals"("space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_topic_relations" ADD CONSTRAINT "information_topic_relations_to_goal_fkey" FOREIGN KEY ("to_space_id","to_goal_id") REFERENCES "public"."source_goals"("space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_information_supply_grants_project" ON "information_supply_grants" USING btree ("space_id","target_project_id","status");--> statement-breakpoint
CREATE INDEX "ix_information_supply_grants_goal" ON "information_supply_grants" USING btree ("goal_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_information_supply_grants_active" ON "information_supply_grants" USING btree ("goal_id","target_project_id") WHERE status = 'active';--> statement-breakpoint
CREATE INDEX "ix_information_topic_relations_owner" ON "information_topic_relations" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_information_topic_relations_active" ON "information_topic_relations" USING btree ("owner_user_id","kind","from_goal_id","to_goal_id") WHERE status = 'active';

RESET search_path;

CREATE TABLE "host_cli_copy_generations" (
	"host_id" varchar(36) NOT NULL,
	"runtime_key" varchar(64) NOT NULL,
	"installation" varchar(64) NOT NULL,
	"generation" varchar(36) NOT NULL,
	"appeared_at" timestamp with time zone NOT NULL,
	CONSTRAINT "host_cli_copy_generations_pkey" PRIMARY KEY("host_id","runtime_key","installation")
);
--> statement-breakpoint
ALTER TABLE "host_cli_copy_generations" ADD CONSTRAINT "host_cli_copy_generations_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

-- Shared Project Automations: provenance and an optional explicit manager restriction.
-- created_by_user_id is provenance only; owner_user_id stays the responsible person
-- whose authority an unattended fire runs under. Existing rows record their owner
-- as their creator; every create path writes it.
ALTER TABLE "automations" ADD COLUMN "created_by_user_id" varchar(36);--> statement-breakpoint
UPDATE "automations" SET "created_by_user_id" = "owner_user_id" WHERE "created_by_user_id" IS NULL;--> statement-breakpoint
ALTER TABLE "automations" ADD COLUMN "manager_user_ids" varchar(36)[];--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "automations_created_by_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "automations" ADD CONSTRAINT "ck_automations_manager_user_ids" CHECK (manager_user_ids IS NULL OR cardinality(manager_user_ids) BETWEEN 1 AND 50);


RESET search_path;

-- rainver:maintenance
-- Retires pre-upgrade user automation task configuration once; see the block below.
-- A retired Gmail monitor stays as the anchor of its match ledger (gmail_monitor_matches cascades on delete);
-- 0050 records the same constraint in the schema snapshot.
ALTER TABLE "gmail_monitor_rules" DROP CONSTRAINT "ck_gmail_monitor_rules_status";--> statement-breakpoint
ALTER TABLE "gmail_monitor_rules" ADD CONSTRAINT "ck_gmail_monitor_rules_status" CHECK (status IN ('active', 'paused', 'retired'));--> statement-breakpoint
CREATE TABLE "upgrade_retirement_runs" (
	"key" varchar(128) PRIMARY KEY NOT NULL,
	"applied_at" timestamp with time zone NOT NULL,
	"summary_json" jsonb NOT NULL
);
--> statement-breakpoint
-- One-time retirement of every pre-upgrade user automation task configuration (owner decision, option A:
-- no compatibility layer, no dual read; people rebuild their tasks after the upgrade). Applied only offline through
-- the maintenance upgrade, which takes the pre-migration dump first (COMMANDS: start.sh --prod --maintenance).
--
-- Kept: business data, mail ledgers and application facts, history (runs, fire records, deliveries, executions,
-- outputs), account connections (gmail_connections, source_connections), independent authorizations (on-demand Gmail
-- grants, read delegations, information supply grants), memberships, Project board Tasks, system jobs
-- (information_digest schedules, the Project Research workflow bridge, Project Research intake rules) and personal
-- reminder preferences (event-derived, not a task).
--
-- Retired, per category of .agent/modules/automations.md "Schedule control coverage":
--   automation                user targets; deleted when nothing references them, otherwise archived in place with
--                             their configuration emptied and `retired_by_upgrade` set (never resumable); grants
--                             revoked, schedule archived, queued fire intents cancelled
--   gmail_digest / gmail_application_update   status 'ended' (history and ledger kept), their scheduled consents revoked
--   gmail_monitor             rules set 'retired' in place: never matched, listed, reused or resumed; their match
--                             ledger (which cascades on delete), the rule digests' items and Inbox history stay
--   gmail_mailbox             derived, nothing to retire (no monitor or digest remains to want frequent checks)
--   daily_capture_report      settings deleted (= disabled); schedule paused, last reported day kept
--   phd_opportunity_search    its schedule row (its whole configuration) deleted
--   phd_reminders             untouched (derived from item due dates; the person's own preference)
--   source_processing_rule    archived with their schedules, their queued runs cancelled (Project Research intake
--                             rules kept)
--   source_channel            collection schedule removed (manual), queued scans skipped (Source backfills, an
--                             independent authorization, kept); the channel and its items stay
--   source_goal               paused with `retired_by_upgrade` (items and reads stay visible; never resumable)
--   project_monitoring        active version pointer cleared, its schedule deleted and queued collections cancelled;
--                             versions, operations and results stay as history
-- and every pending card that would recreate one of them is superseded.
--
-- The block runs at most once: it records `upgrade_retirement_runs` and returns at once when that row exists, so a
-- repeated run never touches anything created after the upgrade. Everything is in this migration's transaction.
DO $retire$
DECLARE
  k constant text := 'project_collaboration_2026_12';
  cutoff constant timestamptz := now();
  summary jsonb := '{}'::jsonb;
  n integer;
BEGIN
  IF EXISTS (SELECT 1 FROM upgrade_retirement_runs WHERE key = k) THEN
    RETURN;
  END IF;

  -- automation ---------------------------------------------------------------------------------------------------
  CREATE TEMP TABLE retire_automation ON COMMIT DROP AS
    SELECT a.id, a.space_id,
           EXISTS (SELECT 1 FROM automation_runs r WHERE r.automation_id = a.id)
           OR EXISTS (SELECT 1 FROM workflow_executions w WHERE w.automation_id = a.id)
           OR EXISTS (SELECT 1 FROM autonomy_ticks t WHERE t.automation_id = a.id) AS has_history
      FROM automations a
     WHERE a.created_at <= cutoff
       AND COALESCE(a.config_json->>'target_type', 'agent_run') IN
           ('agent_run', 'workflow', 'knowledge_retrieval_maintenance', 'context_ops_review_cycle', 'autonomous_tick')
       AND COALESCE(a.config_json->>'purpose', '') <> 'project_research_workflow_execution'
       AND NOT (COALESCE(a.config_json, '{}'::jsonb) ? 'retired_by_upgrade');

  UPDATE jobs j SET status = 'cancelled', updated_at = cutoff
    FROM retire_automation ra
   WHERE j.job_type = 'automation_fire' AND j.status IN ('pending', 'claimed')
     AND j.payload_json->'input'->>'automation_id' = ra.id;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('automation_fire_jobs_cancelled', n);

  UPDATE automation_credential_grants g SET status = 'revoked', revoked_at = cutoff, revoked_by_user_id = NULL
    FROM retire_automation ra WHERE g.automation_id = ra.id AND g.status = 'active';
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('automation_grants_revoked', n);

  DELETE FROM scheduler_tasks st USING retire_automation ra
   WHERE st.task_type = 'automation' AND st.task_key = ra.id AND NOT ra.has_history;
  DELETE FROM automation_credential_grants g USING retire_automation ra
   WHERE g.automation_id = ra.id AND NOT ra.has_history;
  DELETE FROM automations a USING retire_automation ra WHERE a.id = ra.id AND NOT ra.has_history;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('automations_deleted', n);

  UPDATE scheduler_tasks st SET status = 'archived', next_run_at = NULL, updated_at = cutoff
    FROM retire_automation ra WHERE st.task_type = 'automation' AND st.task_key = ra.id AND ra.has_history;
  UPDATE automations a
     SET status = 'archived', manager_user_ids = NULL, updated_at = cutoff,
         config_json = jsonb_build_object('target_type', COALESCE(a.config_json->>'target_type', 'agent_run'),
                                          'retired_by_upgrade', k)
    FROM retire_automation ra WHERE a.id = ra.id AND ra.has_history;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('automations_archived_with_history', n);

  -- gmail_digest and gmail_application_update -------------------------------------------------------------------
  UPDATE gmail_digests SET status = 'ended', ended_at = cutoff, updated_at = cutoff
   WHERE status <> 'ended' AND created_at <= cutoff;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('gmail_digests_ended', n);
  UPDATE plugin_data_grants SET status = 'revoked', revoked_at = cutoff
   WHERE status = 'active' AND plugin_id = 'core:gmail_digest'
     AND purpose IN ('daily_digest', 'rule_digest', 'application_update');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('gmail_scheduled_consents_revoked', n);

  -- gmail_monitor --------------------------------------------------------------------------------------------------
  UPDATE gmail_monitor_rules SET status = 'retired', updated_at = cutoff WHERE status <> 'retired' AND created_at <= cutoff;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('gmail_monitors_retired', n);

  -- daily_capture_report -------------------------------------------------------------------------------------------
  DELETE FROM settings WHERE settings_key = 'daily_capture_report.settings';
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('daily_capture_report_settings_deleted', n);
  UPDATE scheduler_tasks SET status = 'paused', next_run_at = NULL, updated_at = cutoff
   WHERE task_type = 'daily_capture_report' AND status <> 'paused';

  -- phd_opportunity_search -----------------------------------------------------------------------------------------
  DELETE FROM scheduler_tasks WHERE task_type = 'phd_opportunity_search';
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('phd_opportunity_searches_deleted', n);

  -- project_monitoring (before rules: its relevance rule is retired below) ------------------------------------------
  UPDATE projects SET active_information_monitoring_version_id = NULL
   WHERE active_information_monitoring_version_id IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('project_monitoring_cleared', n);
  DELETE FROM scheduler_tasks WHERE task_type = 'project_information_monitoring';
  UPDATE jobs SET status = 'cancelled', updated_at = cutoff
   WHERE job_type = 'project_information_monitoring' AND status IN ('pending', 'claimed');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('project_monitoring_jobs_cancelled', n);

  -- source_processing_rule -----------------------------------------------------------------------------------------
  CREATE TEMP TABLE retire_rule ON COMMIT DROP AS
    SELECT id FROM source_post_processing_rules
     WHERE status <> 'archived' AND created_at <= cutoff
       AND NOT (COALESCE(input_config_json, '{}'::jsonb) ? 'research_question_version');
  UPDATE source_post_processing_rules r SET status = 'archived', updated_at = cutoff
    FROM retire_rule rr WHERE r.id = rr.id;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('source_processing_rules_archived', n);
  UPDATE scheduler_tasks st SET status = 'archived', next_run_at = NULL, updated_at = cutoff
    FROM retire_rule rr WHERE st.task_type = 'source_post_processing_rule' AND st.task_key = rr.id;
  UPDATE jobs j SET status = 'cancelled', updated_at = cutoff
    FROM retire_rule rr
   WHERE j.job_type = 'source_post_processing_event' AND j.status IN ('pending', 'claimed')
     AND rr.id IN (j.payload_json->>'rule_id', j.payload_json->'request'->>'rule_id');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('source_processing_jobs_cancelled', n);

  -- source_channel -------------------------------------------------------------------------------------------------
  UPDATE source_channels SET fetch_frequency = 'manual', schedule_rule_json = NULL, updated_at = cutoff
   WHERE fetch_frequency <> 'manual' OR schedule_rule_json IS NOT NULL;
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('source_channel_schedules_removed', n);
  UPDATE extraction_jobs SET status = 'skipped', error_code = 'retired_by_upgrade', completed_at = cutoff
   WHERE job_type = 'connection_scan' AND status = 'pending' AND created_at <= cutoff
     AND NOT (COALESCE(metadata_json, '{}'::jsonb) ? 'source_backfill_plan_id');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('source_scans_skipped', n);

  -- source_goal (channel topics are the channels' schedules above) --------------------------------------------------
  UPDATE scheduler_tasks st SET status = 'archived', next_run_at = NULL, updated_at = cutoff
    FROM source_goals g
   WHERE st.task_type = 'source_goal_tick' AND st.task_key = g.id AND g.created_at <= cutoff;
  UPDATE source_goals g
     SET status = CASE WHEN g.status = 'deleted' THEN g.status ELSE 'paused' END,
         compatibility_json = COALESCE(g.compatibility_json, '{}'::jsonb) || jsonb_build_object('retired_by_upgrade', k),
         revision = g.revision + 1, updated_at = cutoff
   WHERE g.created_at <= cutoff AND g.status <> 'deleted'
     AND NOT (g.legacy_channel_id IS NOT NULL AND g.active_version_id IS NULL
              AND g.compatibility_json->>'scheduler_owner' = 'legacy');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('source_goals_retired', n);

  -- pending cards that would recreate or change a retired task ---------------------------------------------------
  UPDATE proposals SET status = 'superseded', updated_at = cutoff
   WHERE status = 'pending' AND proposal_type IN (
     'schedule_request', 'gmail_digest_create', 'gmail_setup', 'gmail_monitor_create',
     'project_information_monitoring_activation', 'project_information_monitoring_details',
     'source_channel_activation', 'source_recipe_activation');
  GET DIAGNOSTICS n = ROW_COUNT; summary := summary || jsonb_build_object('pending_cards_superseded', n);

  INSERT INTO upgrade_retirement_runs (key, applied_at, summary_json) VALUES (k, cutoff, summary);
END
$retire$;


RESET search_path;

-- 0049 already allows `retired` for its one-time retirement; this records the constraint in the schema snapshot.
ALTER TABLE "gmail_monitor_rules" DROP CONSTRAINT "ck_gmail_monitor_rules_status";--> statement-breakpoint
ALTER TABLE "gmail_monitor_rules" ADD CONSTRAINT "ck_gmail_monitor_rules_status" CHECK (status IN ('active', 'paused', 'retired'));

RESET search_path;

ALTER TABLE "gmail_read_delegations" ADD COLUMN "member_user_ids" varchar(36)[];--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" ADD CONSTRAINT "ck_gmail_read_delegations_members" CHECK (member_user_ids IS NULL OR grantee_user_id IS NULL);--> statement-breakpoint
-- ADR 0039 §2: joining a Project no longer waits for mailbox owners, so a Project-wide Gmail read grant made before
-- now covers exactly the people who read the Project at this upgrade (the audience its owner approved, including those
-- they approved joining since); nobody who joins later inherits it unless the owner grants current and future members.
UPDATE "gmail_read_delegations" d
   SET member_user_ids = ARRAY(
     SELECT u.id FROM users u
       JOIN space_memberships sm ON sm.user_id = u.id AND sm.space_id = d.space_id AND sm.status = 'active'
      WHERE u.status = 'active' AND u.id <> d.owner_user_id
        AND EXISTS (
          SELECT 1 FROM projects p JOIN spaces s ON s.id = p.space_id
            LEFT JOIN project_members pm ON pm.space_id = p.space_id AND pm.project_id = p.id AND pm.user_id = u.id AND pm.status = 'active'
           WHERE p.id = d.project_id AND p.space_id = d.space_id AND p.deleted_at IS NULL
             AND (s.type = 'personal' OR p.owner_user_id = u.id OR pm.user_id IS NOT NULL))
      ORDER BY u.id)
 WHERE d.grantee_user_id IS NULL;
--> statement-breakpoint
-- Pending membership approvals are no longer needed: the invitation is decided on its own.
UPDATE "proposals" SET status = 'superseded', updated_at = now()
 WHERE proposal_type = 'project_member_mailbox_approval' AND status = 'pending';


RESET search_path;

-- ADR 0039 §3: a mailbox and Project may hold several independent Gmail digests of one kind. The one-live-digest
-- index goes, and each digest's consent is keyed by the digest it authorizes (`subject_id`), so two digests of one
-- Project, mailbox and purpose each keep their own consent. Compatible with the running release: it inserts digests
-- only after its own check for a live one, and its consents (no subject) stay unique among themselves.
DROP INDEX "uq_gmail_digests_live";--> statement-breakpoint
DROP INDEX "uq_plugin_data_grants_active";--> statement-breakpoint
ALTER TABLE "plugin_data_grants" ADD COLUMN "subject_id" varchar(36);--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "rebuilt_from_digest_id" varchar(36);--> statement-breakpoint
-- Every existing digest consent belongs to the digest that holds it.
UPDATE "plugin_data_grants" g SET subject_id = d.id
  FROM "gmail_digests" d
 WHERE d.grant_id = g.id AND g.scope = 'project' AND g.purpose IN ('daily_digest', 'rule_digest', 'application_update');
--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD CONSTRAINT "gmail_digests_rebuilt_from_digest_id_fkey" FOREIGN KEY ("rebuilt_from_digest_id") REFERENCES "public"."gmail_digests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_gmail_digests_connection_project_kind" ON "gmail_digests" USING btree ("gmail_connection_id","project_id","kind") WHERE status <> 'ended';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_plugin_data_grants_active" ON "plugin_data_grants" USING btree ("space_id","plugin_id","toolset","data_class","scope",COALESCE("target_run_id", ''),COALESCE("data_owner_user_id", ''),COALESCE("project_id", ''),COALESCE("connection_id", ''),COALESCE("purpose", ''),COALESCE("subject_id", '')) WHERE status = 'active';--> statement-breakpoint
ALTER TABLE "plugin_data_grants" ADD CONSTRAINT "ck_plugin_data_grants_subject" CHECK (subject_id IS NULL OR (scope = 'project' AND purpose IS NOT NULL AND purpose IN ('daily_digest', 'rule_digest', 'application_update')));

RESET search_path;

CREATE TABLE "project_resource_grant_events" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"grant_id" varchar(36),
	"use_id" varchar(36),
	"actor_user_id" varchar(36),
	"event" varchar(32) NOT NULL,
	"code" varchar(64),
	"detail" jsonb,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_project_resource_grant_events_event" CHECK (event IN ('granted', 'updated', 'revoked', 'expired', 'ended', 'task_created', 'task_ended', 'run_admitted', 'run_refused', 'request_created', 'request_approved', 'request_rejected')),
	CONSTRAINT "ck_project_resource_grant_events_code" CHECK (code IS NULL OR code ~ '^[a-z_]{1,64}$')
);
--> statement-breakpoint
CREATE TABLE "project_resource_grant_uses" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"grant_id" varchar(36),
	"project_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"resource_kind" varchar(32) NOT NULL,
	"resource_id" varchar(36) NOT NULL,
	"purpose" varchar(32) NOT NULL,
	"subject_kind" varchar(32) NOT NULL,
	"subject_id" varchar(36) NOT NULL,
	"responsible_user_id" varchar(36) NOT NULL,
	"board_task_id" varchar(36),
	"outputs" varchar(32)[],
	"request_proposal_id" varchar(36),
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"end_reason" varchar(64),
	"created_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "ck_project_resource_grant_uses_kind" CHECK (subject_kind IN ('gmail_digest', 'source_goal')),
	CONSTRAINT "ck_project_resource_grant_uses_status" CHECK (status IN ('active', 'ended')),
	CONSTRAINT "ck_project_resource_grant_uses_ended" CHECK ((status = 'ended') = (ended_at IS NOT NULL)),
	CONSTRAINT "ck_project_resource_grant_uses_basis" CHECK (grant_id IS NOT NULL OR request_proposal_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "project_resource_grants" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"resource_kind" varchar(32) NOT NULL,
	"resource_id" varchar(36) NOT NULL,
	"resource_generation" integer NOT NULL,
	"purposes" varchar(32)[] NOT NULL,
	"member_scope" varchar(16) NOT NULL,
	"member_user_ids" varchar(36)[],
	"task_ids" varchar(36)[],
	"read_scope" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"outputs" varchar(32)[],
	"max_tasks" integer,
	"max_runs_per_day" integer,
	"execution" jsonb,
	"expires_at" timestamp with time zone,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"end_reason" varchar(64),
	"ended_at" timestamp with time zone,
	"ended_by_user_id" varchar(36),
	"proposal_id" varchar(36),
	"revision" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_project_resource_grants_kind" CHECK (resource_kind IN ('gmail_mailbox', 'source_connection')),
	CONSTRAINT "ck_project_resource_grants_purposes" CHECK (cardinality(purposes) BETWEEN 1 AND 4 AND purposes <@ ARRAY['application_update', 'project_topic']::varchar[]),
	CONSTRAINT "ck_project_resource_grants_member_scope" CHECK ((member_scope = 'future' AND member_user_ids IS NULL) OR (member_scope IN ('current', 'selected') AND member_user_ids IS NOT NULL AND cardinality(member_user_ids) <= 200)),
	CONSTRAINT "ck_project_resource_grants_tasks" CHECK (task_ids IS NULL OR cardinality(task_ids) BETWEEN 1 AND 50),
	CONSTRAINT "ck_project_resource_grants_read_scope" CHECK (jsonb_typeof(read_scope) = 'object'),
	CONSTRAINT "ck_project_resource_grants_outputs" CHECK (outputs IS NULL OR cardinality(outputs) BETWEEN 1 AND 16),
	CONSTRAINT "ck_project_resource_grants_limits" CHECK ((max_tasks IS NULL OR max_tasks BETWEEN 1 AND 100) AND (max_runs_per_day IS NULL OR max_runs_per_day BETWEEN 1 AND 1000)),
	CONSTRAINT "ck_project_resource_grants_generation" CHECK (resource_generation >= 0),
	CONSTRAINT "ck_project_resource_grants_status" CHECK (status IN ('active', 'revoked', 'expired', 'ended')),
	CONSTRAINT "ck_project_resource_grants_ended" CHECK ((status = 'active') = (ended_at IS NULL) AND (status = 'active' OR end_reason IS NOT NULL)),
	CONSTRAINT "ck_project_resource_grants_end_reason" CHECK (end_reason IS NULL OR end_reason ~ '^[a-z_]{1,64}$'),
	CONSTRAINT "ck_project_resource_grants_revision" CHECK (revision >= 0)
);
--> statement-breakpoint
ALTER TABLE "project_resource_grant_events" ADD CONSTRAINT "project_resource_grant_events_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_events" ADD CONSTRAINT "project_resource_grant_events_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_events" ADD CONSTRAINT "project_resource_grant_events_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "public"."project_resource_grants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_events" ADD CONSTRAINT "project_resource_grant_events_actor_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_uses" ADD CONSTRAINT "project_resource_grant_uses_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_uses" ADD CONSTRAINT "project_resource_grant_uses_grant_id_fkey" FOREIGN KEY ("grant_id") REFERENCES "public"."project_resource_grants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_uses" ADD CONSTRAINT "project_resource_grant_uses_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grant_uses" ADD CONSTRAINT "project_resource_grant_uses_responsible_user_id_fkey" FOREIGN KEY ("responsible_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grants" ADD CONSTRAINT "project_resource_grants_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grants" ADD CONSTRAINT "project_resource_grants_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grants" ADD CONSTRAINT "project_resource_grants_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_resource_grants" ADD CONSTRAINT "project_resource_grants_ended_by_user_id_fkey" FOREIGN KEY ("ended_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_project_resource_grant_events_grant" ON "project_resource_grant_events" USING btree ("grant_id","created_at");--> statement-breakpoint
CREATE INDEX "ix_project_resource_grant_events_project" ON "project_resource_grant_events" USING btree ("space_id","project_id","created_at");--> statement-breakpoint
CREATE INDEX "ix_project_resource_grant_uses_grant" ON "project_resource_grant_uses" USING btree ("grant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_resource_grant_uses_subject" ON "project_resource_grant_uses" USING btree ("subject_kind","subject_id");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_resource_grant_uses_request" ON "project_resource_grant_uses" USING btree ("request_proposal_id") WHERE request_proposal_id IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_project_resource_grants_project" ON "project_resource_grants" USING btree ("space_id","project_id","status");--> statement-breakpoint
CREATE INDEX "ix_project_resource_grants_owner" ON "project_resource_grants" USING btree ("space_id","owner_user_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_resource_grants_live" ON "project_resource_grants" USING btree ("project_id","resource_kind","resource_id") WHERE status = 'active';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_resource_grants_proposal" ON "project_resource_grants" USING btree ("proposal_id") WHERE proposal_id IS NOT NULL;

RESET search_path;

DROP INDEX "uq_project_resource_grant_uses_subject";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_resource_grant_uses_subject" ON "project_resource_grant_uses" USING btree ("subject_kind","subject_id","resource_id") WHERE status = 'active';

RESET search_path;

DROP INDEX "uq_source_post_processing_rules_active_name";

RESET search_path;

-- rainver:maintenance
-- Several independent monitorings per Project (ADR 0039 §3). The running release reads projects'
-- active_information_monitoring_version_id / information_monitoring_paused, which this drops: offline only.
--
-- Only live configuration moves: a Project's current pointer (set after migration 0049's one-time retirement, which
-- cleared every pre-upgrade pointer) and the versions created after that retirement become its first monitoring, with
-- its pause flag and its schedule row (re-keyed from the Project id to the monitoring id). Versions retired by 0049
-- keep monitoring_id NULL: history that no monitoring reads, addresses or resumes. There is no dual read. A local day's
-- daily-window collection is unique per monitoring (no longer per Project).
CREATE TABLE "project_information_monitorings" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"active_version_id" varchar(36),
	"paused" integer DEFAULT 1 NOT NULL,
	"created_by_user_id" varchar(36) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "uq_project_monitoring_identity" UNIQUE("id","project_id","space_id")
);
--> statement-breakpoint
ALTER TABLE "project_information_monitoring_versions" DROP CONSTRAINT "uq_project_monitoring_version";--> statement-breakpoint
ALTER TABLE "projects" DROP CONSTRAINT "projects_monitoring_version_fkey";--> statement-breakpoint
ALTER TABLE "project_information_monitoring_versions" ADD COLUMN "monitoring_id" varchar(36);--> statement-breakpoint
DROP INDEX "uq_project_operations_monitoring_day";--> statement-breakpoint
DO $monitorings$
DECLARE
  cutoff constant timestamptz := COALESCE(
    (SELECT applied_at FROM upgrade_retirement_runs WHERE key = 'project_collaboration_2026_12'), '-infinity'::timestamptz);
BEGIN
  CREATE TEMP TABLE live_monitoring ON COMMIT DROP AS
    SELECT gen_random_uuid()::text AS id, p.id AS project_id, p.space_id, p.active_information_monitoring_version_id AS active_id,
           p.information_monitoring_paused AS paused
      FROM projects p
     WHERE p.active_information_monitoring_version_id IS NOT NULL
        OR EXISTS (SELECT 1 FROM project_information_monitoring_versions v
                    WHERE v.project_id = p.id AND v.space_id = p.space_id AND v.created_at > cutoff);

  INSERT INTO project_information_monitorings (id, space_id, project_id, active_version_id, paused, created_by_user_id, created_at, updated_at)
  SELECT lm.id, lm.space_id, lm.project_id, NULL, lm.paused, first.created_by_user_id, first.created_at, now()
    FROM live_monitoring lm
    JOIN LATERAL (SELECT v.created_by_user_id, v.created_at FROM project_information_monitoring_versions v
                   WHERE v.project_id = lm.project_id AND v.space_id = lm.space_id AND (v.created_at > cutoff OR v.id = lm.active_id)
                   ORDER BY v.version LIMIT 1) first ON true;

  UPDATE project_information_monitoring_versions v SET monitoring_id = lm.id
    FROM live_monitoring lm
   WHERE v.project_id = lm.project_id AND v.space_id = lm.space_id AND (v.created_at > cutoff OR v.id = lm.active_id);

  UPDATE project_information_monitorings m SET active_version_id = lm.active_id
    FROM live_monitoring lm WHERE m.id = lm.id AND lm.active_id IS NOT NULL;

  -- The schedule row of a Project's monitoring is now the monitoring's; any other one is not a live monitoring.
  UPDATE scheduler_tasks t SET task_key = lm.id, metadata_json = t.metadata_json || jsonb_build_object('project_id', lm.project_id)
    FROM live_monitoring lm
   WHERE t.task_type = 'project_information_monitoring' AND t.task_key = lm.project_id AND t.space_id = lm.space_id;
  DELETE FROM scheduler_tasks t WHERE t.task_type = 'project_information_monitoring'
     AND NOT EXISTS (SELECT 1 FROM project_information_monitorings m WHERE m.id = t.task_key);

  -- Collections of a live monitoring name it (each monitoring runs, recovers and is reported on its own), and their
  -- idempotency keys take the monitoring's form, so a slot's collection stopped by the upgrade is resumed, not doubled.
  UPDATE project_operations o SET progress_json = jsonb_set(o.progress_json || jsonb_build_object('monitoring_id', v.monitoring_id),
         '{idempotency,key}',
         to_jsonb('information_monitoring:' || v.monitoring_id || ':' || substr(o.progress_json->'idempotency'->>'key', length('information_monitoring:') + 1)))
    FROM project_information_monitoring_versions v
   WHERE o.progress_json->>'purpose' = 'information_monitoring' AND v.id = o.progress_json->>'version_id'
     AND v.space_id = o.space_id AND v.monitoring_id IS NOT NULL
     AND o.progress_json->'idempotency'->>'key' LIKE 'information_monitoring:%';
  UPDATE project_operations o SET progress_json = o.progress_json || jsonb_build_object('monitoring_id', v.monitoring_id)
    FROM project_information_monitoring_versions v
   WHERE o.progress_json->>'purpose' = 'information_monitoring' AND v.id = o.progress_json->>'version_id'
     AND v.space_id = o.space_id AND v.monitoring_id IS NOT NULL AND NOT (o.progress_json ? 'monitoring_id');
END
$monitorings$;
--> statement-breakpoint
ALTER TABLE "project_information_monitoring_versions" ADD CONSTRAINT "uq_project_monitoring_version_owner" UNIQUE("id","monitoring_id","space_id");--> statement-breakpoint
ALTER TABLE "project_information_monitoring_versions" ADD CONSTRAINT "uq_project_monitoring_version" UNIQUE("space_id","monitoring_id","version");--> statement-breakpoint
ALTER TABLE "project_information_monitorings" ADD CONSTRAINT "project_information_monitorings_project_id_space_id_projects_id_space_id_fk" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_information_monitorings" ADD CONSTRAINT "project_monitorings_active_version_fkey" FOREIGN KEY ("active_version_id","id","space_id") REFERENCES "public"."project_information_monitoring_versions"("id","monitoring_id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_information_monitorings" ADD CONSTRAINT "project_information_monitorings_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_project_operations_monitoring_day" ON "project_operations" USING btree ("space_id","project_id",(progress_json->>'monitoring_id'),(progress_json->>'local_date')) WHERE kind='custom' AND progress_json->>'purpose'='information_monitoring' AND progress_json->>'run_kind'='daily';--> statement-breakpoint
CREATE INDEX "ix_project_monitorings_project" ON "project_information_monitorings" USING btree ("space_id","project_id");--> statement-breakpoint
ALTER TABLE "project_information_monitoring_versions" ADD CONSTRAINT "project_monitoring_versions_monitoring_fkey" FOREIGN KEY ("monitoring_id","project_id","space_id") REFERENCES "public"."project_information_monitorings"("id","project_id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "active_information_monitoring_version_id";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "information_monitoring_paused";


RESET search_path;

-- A Project Source can be offered for Project information monitoring and processing rules too (ADR 0039 §2), and
-- their tasks are uses of the offer. Only the checks widen: no existing offer gains a purpose (each stays what its owner
-- offered), and nothing is backfilled.
ALTER TABLE "project_resource_grant_uses" DROP CONSTRAINT "ck_project_resource_grant_uses_kind";--> statement-breakpoint
ALTER TABLE "project_resource_grants" DROP CONSTRAINT "ck_project_resource_grants_purposes";--> statement-breakpoint
ALTER TABLE "project_resource_grant_uses" ADD CONSTRAINT "ck_project_resource_grant_uses_kind" CHECK (subject_kind IN ('gmail_digest', 'source_goal', 'project_monitoring', 'source_processing_rule'));--> statement-breakpoint
ALTER TABLE "project_resource_grants" ADD CONSTRAINT "ck_project_resource_grants_purposes" CHECK (cardinality(purposes) BETWEEN 1 AND 4 AND purposes <@ ARRAY['application_update', 'project_topic', 'project_monitoring', 'processing_rule']::varchar[]);

RESET search_path;

-- A processing rule's unattended runs are for its responsible person (ADR 0039 §1), not its creator, who stays as
-- provenance only. Existing rules start with the person their active use of a Source offer names, else their creator.
ALTER TABLE "source_post_processing_rules" ADD COLUMN "responsible_user_id" varchar(36);--> statement-breakpoint
UPDATE "source_post_processing_rules" r SET "responsible_user_id" = COALESCE(
  (SELECT u."responsible_user_id" FROM "project_resource_grant_uses" u
    WHERE u."subject_kind" = 'source_processing_rule' AND u."subject_id" = r."id" AND u."status" = 'active'
    ORDER BY u."created_at" DESC LIMIT 1),
  r."created_by_user_id");--> statement-breakpoint
ALTER TABLE "source_post_processing_rules" ALTER COLUMN "responsible_user_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "source_post_processing_rules" ADD CONSTRAINT "source_post_processing_rules_responsible_user_id_fkey" FOREIGN KEY ("responsible_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;


RESET search_path;

-- rainver:maintenance
-- A Run keeps exact, immutable references to receipt/proof pairs. Consecutive
-- slots form one inclusive range. Rank older, widely inherited receipts first
-- so an accumulating history normally needs only one range per Run.
DO $compact$
DECLARE
  s record;
  packed jsonb;
  restored jsonb;
BEGIN
  FOR s IN SELECT id, space_id, metadata_json->'scoped_note_dependencies' AS deps,
                  metadata_json ? 'scoped_note_index' AS already_indexed
             FROM sessions WHERE metadata_json ? 'scoped_note_dependencies'
  LOOP
    IF s.already_indexed OR jsonb_typeof(s.deps) <> 'object' THEN
      RAISE EXCEPTION 'Unexpected scoped Note state in Session %', s.id;
    END IF;

    WITH copies AS MATERIALIZED (
      SELECT r.key AS run_id, e.key AS receipt, e.value AS proof
      FROM jsonb_each(s.deps) r CROSS JOIN LATERAL jsonb_each(r.value) e
    ), pairs AS MATERIALIZED (
      SELECT receipt, proof, dense_rank() OVER (ORDER BY proof) - 1 AS proof_id,
             row_number() OVER (ORDER BY count(*) DESC, receipt, proof) - 1 AS slot
      FROM copies GROUP BY receipt, proof
    ), numbered AS (
      SELECT c.run_id, p.slot, p.slot - row_number() OVER (PARTITION BY c.run_id ORDER BY p.slot) AS grp
      FROM copies c JOIN pairs p USING (receipt, proof)
    ), spans AS (
      SELECT run_id, min(slot) AS lo, max(slot) AS hi FROM numbered GROUP BY run_id, grp
    ), refs AS (
      SELECT r.key, coalesce(jsonb_agg(jsonb_build_array(lo,hi) ORDER BY lo)
                              FILTER (WHERE lo IS NOT NULL), '[]') AS ranges
      FROM jsonb_object_keys(s.deps) r(key) LEFT JOIN spans ON spans.run_id=r.key GROUP BY r.key
    )
    SELECT jsonb_build_object(
      'scoped_note_index', jsonb_build_object(
        'proofs', coalesce((SELECT jsonb_agg(proof ORDER BY proof_id)
                            FROM (SELECT DISTINCT proof_id,proof FROM pairs) d), '[]'),
        'entries', coalesce((SELECT jsonb_agg(jsonb_build_array(receipt,proof_id) ORDER BY slot) FROM pairs), '[]')),
      'scoped_note_dependencies', coalesce((SELECT jsonb_object_agg(key,ranges) FROM refs), '{}'))
    INTO packed;

    -- Round-trip every Run independently, including empty, conflicting and
    -- refused (JSON null) copies. Never collapse two versions of a receipt.
    WITH entries AS MATERIALIZED (
      SELECT n-1 AS slot, pair->>0 AS receipt, packed->'scoped_note_index'->'proofs'->((pair->>1)::int) AS proof
      FROM jsonb_array_elements(packed#>'{scoped_note_index,entries}') WITH ORDINALITY e(pair,n)
    ), expanded AS (
      SELECT r.key, coalesce(jsonb_object_agg_unique(e.receipt,e.proof)
                             FILTER (WHERE e.receipt IS NOT NULL), '{}') AS deps
      FROM jsonb_each(packed->'scoped_note_dependencies') r
      LEFT JOIN LATERAL jsonb_array_elements(r.value) span ON true
      LEFT JOIN LATERAL generate_series((span->>0)::bigint,(span->>1)::bigint) g(slot) ON true
      LEFT JOIN entries e USING (slot)
      GROUP BY r.key
    )
    SELECT coalesce(jsonb_object_agg(key,deps),'{}') INTO restored FROM expanded;
    IF restored IS DISTINCT FROM s.deps THEN
      RAISE EXCEPTION 'Scoped Note receipt mismatch in Session %', s.id;
    END IF;

    UPDATE sessions SET metadata_json=metadata_json || packed WHERE id=s.id AND space_id=s.space_id;
  END LOOP;
END
$compact$;


RESET search_path;

CREATE TABLE "information_library_bodies" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"body_hash" varchar(64) NOT NULL,
	"body_text" text NOT NULL,
	"byte_size" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_information_library_bodies_hash" UNIQUE("owner_user_id","space_id","body_hash"),
	CONSTRAINT "uq_information_library_bodies_id_space" UNIQUE("id","space_id"),
	CONSTRAINT "ck_information_library_bodies_size" CHECK (byte_size >= 0)
);
--> statement-breakpoint
CREATE TABLE "information_library_entries" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"owner_user_id" varchar(36) NOT NULL,
	"identity_key" text NOT NULL,
	"title" varchar(1024) NOT NULL,
	"canonical_url" text,
	"status" varchar(16) DEFAULT 'retained' NOT NULL,
	"retention_basis" varchar(16) NOT NULL,
	"current_version_id" varchar(36),
	"published_at" timestamp with time zone,
	"first_retained_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"blocked_at" timestamp with time zone,
	"recollected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_information_library_entries_identity" UNIQUE("owner_user_id","space_id","identity_key"),
	CONSTRAINT "uq_information_library_entries_id_space" UNIQUE("id","space_id"),
	CONSTRAINT "ck_information_library_entries_status" CHECK (status IN ('retained','removed','blocked')),
	CONSTRAINT "ck_information_library_entries_basis" CHECK (retention_basis IN ('follow','favorite','kept')),
	CONSTRAINT "ck_information_library_entries_blocked" CHECK ((status = 'blocked') = (blocked_at IS NOT NULL)),
	CONSTRAINT "ck_information_library_entries_retained_version" CHECK (status = 'retained' OR current_version_id IS NULL)
);
--> statement-breakpoint
CREATE TABLE "information_library_origins" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"entry_id" varchar(36) NOT NULL,
	"source_item_id" varchar(36) NOT NULL,
	"origin_key" varchar(36) NOT NULL,
	"basis" varchar(16) NOT NULL,
	"goal_id" varchar(36),
	"project_id" varchar(36),
	"source_connection_id" varchar(36),
	"source_name" varchar(512),
	"source_url" text,
	"first_collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_collected_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_information_library_origins_origin" UNIQUE("entry_id","source_item_id","origin_key"),
	CONSTRAINT "ck_information_library_origins_basis" CHECK (basis IN ('follow','favorite','kept'))
);
--> statement-breakpoint
CREATE TABLE "information_library_versions" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"entry_id" varchar(36) NOT NULL,
	"body_id" varchar(36) NOT NULL,
	"body_hash" varchar(64) NOT NULL,
	"source_item_id" varchar(36),
	"captured_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_information_library_versions_body" UNIQUE("entry_id","body_hash")
);
--> statement-breakpoint
ALTER TABLE "information_library_bodies" ADD CONSTRAINT "information_library_bodies_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_bodies" ADD CONSTRAINT "information_library_bodies_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_entries" ADD CONSTRAINT "information_library_entries_space_id_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_entries" ADD CONSTRAINT "information_library_entries_owner_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_origins" ADD CONSTRAINT "information_library_origins_entry_fkey" FOREIGN KEY ("entry_id","space_id") REFERENCES "public"."information_library_entries"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_versions" ADD CONSTRAINT "information_library_versions_entry_fkey" FOREIGN KEY ("entry_id","space_id") REFERENCES "public"."information_library_entries"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_library_versions" ADD CONSTRAINT "information_library_versions_body_fkey" FOREIGN KEY ("body_id","space_id") REFERENCES "public"."information_library_bodies"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_information_library_entries_owner" ON "information_library_entries" USING btree ("owner_user_id","status","last_collected_at");--> statement-breakpoint
CREATE INDEX "ix_information_library_origins_item" ON "information_library_origins" USING btree ("space_id","source_item_id");--> statement-breakpoint
CREATE INDEX "ix_information_library_versions_entry" ON "information_library_versions" USING btree ("entry_id","captured_at");

RESET search_path;

ALTER TABLE "information_library_origins" ADD COLUMN "last_captured_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "information_library_versions" ADD COLUMN "last_captured_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_information_library_bodies_space" ON "information_library_bodies" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "ix_information_library_entries_space" ON "information_library_entries" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "ix_information_library_versions_body" ON "information_library_versions" USING btree ("body_id","space_id");--> statement-breakpoint
-- Existing versions were seen once at their recorded capture time.
UPDATE "information_library_versions" SET "last_captured_at" = "captured_at";


RESET search_path;

CREATE TABLE "source_goal_source_changes" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"goal_id" varchar(36) NOT NULL,
	"source_connection_id" varchar(36) NOT NULL,
	"preference" varchar(16) NOT NULL,
	"previous_preference" varchar(16) NOT NULL,
	"actor_kind" varchar(16) NOT NULL,
	"actor_user_id" varchar(36) NOT NULL,
	"run_id" varchar(36),
	"reason" text NOT NULL,
	"undo_of_change_id" varchar(36),
	"undone_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_source_goal_source_changes_space_id" UNIQUE("space_id","id"),
	CONSTRAINT "ck_source_goal_source_changes_preference" CHECK ("source_goal_source_changes"."preference" IN ('pinned','excluded','none') AND "source_goal_source_changes"."previous_preference" IN ('pinned','excluded','none')),
	CONSTRAINT "ck_source_goal_source_changes_actor" CHECK (("source_goal_source_changes"."actor_kind"='person' AND "source_goal_source_changes"."run_id" IS NULL) OR ("source_goal_source_changes"."actor_kind"='agent' AND "source_goal_source_changes"."run_id" IS NOT NULL)),
	CONSTRAINT "ck_source_goal_source_changes_reason" CHECK (char_length("source_goal_source_changes"."reason") BETWEEN 1 AND 500)
);
--> statement-breakpoint
ALTER TABLE "source_goal_source_changes" ADD CONSTRAINT "source_goal_source_changes_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_goal_source_changes" ADD CONSTRAINT "source_goal_source_changes_space_id_goal_id_source_goals_space_id_id_fk" FOREIGN KEY ("space_id","goal_id") REFERENCES "public"."source_goals"("space_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "source_goal_source_changes" ADD CONSTRAINT "source_goal_source_changes_source_connection_id_space_id_source_connections_id_space_id_fk" FOREIGN KEY ("source_connection_id","space_id") REFERENCES "public"."source_connections"("id","space_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_source_goal_source_changes_goal" ON "source_goal_source_changes" USING btree ("goal_id","source_connection_id","seq");

RESET search_path;

CREATE TABLE "information_recommendation_feedback" (
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"key_hash" varchar(64) NOT NULL,
	"signal" varchar(24) NOT NULL,
	"origins_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "information_recommendation_feedback_pkey" PRIMARY KEY("user_id","key_hash"),
	CONSTRAINT "ck_information_recommendation_feedback_signal" CHECK (signal IN ('not_interested','more_like_this')),
	CONSTRAINT "ck_information_recommendation_feedback_origins" CHECK (jsonb_typeof(origins_json) = 'array')
);
--> statement-breakpoint
CREATE TABLE "information_recommendation_profiles" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"reset_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "information_recommendation_settings" (
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"target" varchar(16) NOT NULL,
	"target_space_id" varchar(36) NOT NULL,
	"target_id" varchar(36) NOT NULL,
	"setting" varchar(16) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "information_recommendation_settings_pkey" PRIMARY KEY("user_id","target","target_id"),
	CONSTRAINT "ck_information_recommendation_settings_target" CHECK (target IN ('topic','source')),
	CONSTRAINT "ck_information_recommendation_settings_setting" CHECK (setting IN ('more','less','neutral'))
);
--> statement-breakpoint
CREATE TABLE "information_recommendation_shown" (
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"key_hash" varchar(64) NOT NULL,
	"origins_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"items_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"shown_days" integer DEFAULT 1 NOT NULL,
	"first_shown_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_shown_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "information_recommendation_shown_pkey" PRIMARY KEY("user_id","key_hash"),
	CONSTRAINT "ck_information_recommendation_shown_days" CHECK (shown_days >= 1),
	CONSTRAINT "ck_information_recommendation_shown_json" CHECK (jsonb_typeof(origins_json) = 'array' AND jsonb_typeof(items_json) = 'array')
);
--> statement-breakpoint
ALTER TABLE "information_recommendation_feedback" ADD CONSTRAINT "information_recommendation_feedback_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_feedback" ADD CONSTRAINT "information_recommendation_feedback_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_profiles" ADD CONSTRAINT "information_recommendation_profiles_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_profiles" ADD CONSTRAINT "information_recommendation_profiles_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_settings" ADD CONSTRAINT "information_recommendation_settings_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_settings" ADD CONSTRAINT "information_recommendation_settings_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_shown" ADD CONSTRAINT "information_recommendation_shown_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_recommendation_shown" ADD CONSTRAINT "information_recommendation_shown_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_information_recommendation_shown_days" ON "information_recommendation_shown" USING btree ("user_id","shown_days");

RESET search_path;

ALTER TABLE "source_item_user_states" ADD COLUMN "favorited_at" timestamp with time zone;--> statement-breakpoint
-- Existing stars have no recorded star time. Date them by the row's creation, the earliest moment the star could
-- have been set, so a later progress or read-status write never makes an old star look new (recommendation
-- evidence counts only stars set after the person's last reset).
UPDATE "source_item_user_states" SET "favorited_at" = "created_at" WHERE "favorite" AND "favorited_at" IS NULL;


RESET search_path;

CREATE TABLE "information_alert_deliveries" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"dedupe_key" varchar(160) NOT NULL,
	"basis" varchar(16) NOT NULL,
	"rule_id" varchar(36),
	"reason" varchar(24) NOT NULL,
	"priority" varchar(8) NOT NULL,
	"item_space_id" varchar(36) NOT NULL,
	"source_item_id" varchar(36) NOT NULL,
	"goal_id" varchar(36) NOT NULL,
	"source_connection_id" varchar(36) NOT NULL,
	"goal_run_id" varchar(36),
	"result_key_hash" varchar(64) NOT NULL,
	"status" varchar(16) DEFAULT 'queued' NOT NULL,
	"withdrawn_reason" varchar(40),
	"wechat_status" varchar(16),
	"note" text,
	"due_at" timestamp with time zone,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_information_alert_deliveries_basis" CHECK (basis IN ('rule','proactive')),
	CONSTRAINT "ck_information_alert_deliveries_priority" CHECK (priority IN ('high','normal')),
	CONSTRAINT "ck_information_alert_deliveries_status" CHECK (status IN ('queued','held','sent','withdrawn')),
	CONSTRAINT "ck_information_alert_deliveries_reason" CHECK (reason IN ('topic','source','keyword','important_change','agent_urgent','deadline','changed_important'))
);
--> statement-breakpoint
CREATE TABLE "information_alert_rules" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"kind" varchar(24) NOT NULL,
	"status" varchar(16) DEFAULT 'active' NOT NULL,
	"urgent" boolean DEFAULT false NOT NULL,
	"target_space_id" varchar(36),
	"goal_id" varchar(36),
	"source_connection_id" varchar(36),
	"keyword" varchar(100),
	"created_by" varchar(16) DEFAULT 'person' NOT NULL,
	"run_id" varchar(36),
	"agent_changed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_information_alert_rules_kind" CHECK (kind IN ('topic','source','keyword','important_change')),
	CONSTRAINT "ck_information_alert_rules_status" CHECK (status IN ('active','paused','cancelled')),
	CONSTRAINT "ck_information_alert_rules_created_by" CHECK (created_by IN ('person','agent')),
	CONSTRAINT "ck_information_alert_rules_target" CHECK ((kind='topic' AND goal_id IS NOT NULL AND source_connection_id IS NULL AND keyword IS NULL)
		OR (kind='source' AND source_connection_id IS NOT NULL AND goal_id IS NULL AND keyword IS NULL)
		OR (kind='keyword' AND keyword IS NOT NULL AND source_connection_id IS NULL)
		OR (kind='important_change' AND keyword IS NULL AND source_connection_id IS NULL)),
	CONSTRAINT "ck_information_alert_rules_space" CHECK ((goal_id IS NULL AND source_connection_id IS NULL) OR target_space_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE "information_alert_settings" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"proactive" boolean DEFAULT true NOT NULL,
	"quiet_enabled" boolean DEFAULT false NOT NULL,
	"quiet_start" varchar(5) DEFAULT '22:00' NOT NULL,
	"quiet_end" varchar(5) DEFAULT '07:00' NOT NULL,
	"time_zone" varchar(64) DEFAULT 'UTC' NOT NULL,
	"urgent_during_quiet" boolean DEFAULT true NOT NULL,
	"wechat" boolean DEFAULT false NOT NULL,
	"agent_changed_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_information_alert_settings_quiet" CHECK (quiet_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' AND quiet_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
ALTER TABLE "information_alert_deliveries" ADD CONSTRAINT "information_alert_deliveries_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_alert_deliveries" ADD CONSTRAINT "information_alert_deliveries_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_alert_rules" ADD CONSTRAINT "information_alert_rules_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_alert_rules" ADD CONSTRAINT "information_alert_rules_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_alert_settings" ADD CONSTRAINT "information_alert_settings_user_fkey" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "information_alert_settings" ADD CONSTRAINT "information_alert_settings_space_fkey" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "ux_information_alert_deliveries_dedupe" ON "information_alert_deliveries" USING btree ("user_id","dedupe_key");--> statement-breakpoint
CREATE INDEX "ix_information_alert_deliveries_user" ON "information_alert_deliveries" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "ix_information_alert_deliveries_rule" ON "information_alert_deliveries" USING btree ("rule_id");--> statement-breakpoint
CREATE INDEX "ix_information_alert_rules_user" ON "information_alert_rules" USING btree ("user_id","status");--> statement-breakpoint
CREATE INDEX "ix_information_alert_rules_goal" ON "information_alert_rules" USING btree ("goal_id");--> statement-breakpoint
CREATE INDEX "ix_information_alert_rules_source" ON "information_alert_rules" USING btree ("source_connection_id");

RESET search_path;

ALTER TABLE "information_alert_deliveries" ADD COLUMN "agent_urgent" boolean DEFAULT false NOT NULL;

RESET search_path;
