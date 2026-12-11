-- rainver:maintenance
-- rainver:maintenance
-- Previous releases may still read this table when attaching imported history.
DROP TABLE "imported_history_summaries";


RESET search_path;

ALTER TABLE "tasks" ADD COLUMN "due_date_only" boolean DEFAULT false NOT NULL;

RESET search_path;

CREATE TABLE "browser_connectors" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"token_digest" varchar(64),
	"invite_digest" varchar(64),
	"invite_expires_at" timestamp with time zone,
	CONSTRAINT "browser_connectors_token_digest_unique" UNIQUE("token_digest"),
	CONSTRAINT "browser_connectors_invite_digest_unique" UNIQUE("invite_digest"),
	CONSTRAINT "ck_browser_connector_invite" CHECK (("browser_connectors"."invite_digest" IS NULL) = ("browser_connectors"."invite_expires_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "browser_connectors" ADD CONSTRAINT "browser_connectors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;

RESET search_path;

ALTER TABLE "gmail_connections" DROP CONSTRAINT "uq_gmail_connections_credential";--> statement-breakpoint
ALTER TABLE "credentials" ALTER COLUMN "space_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "credentials" ADD COLUMN "gmail_binding_id" varchar(36);--> statement-breakpoint
CREATE INDEX "ix_gmail_connections_credential" ON "gmail_connections" USING btree ("credential_id");--> statement-breakpoint
ALTER TABLE "credentials" ADD CONSTRAINT "ck_credentials_gmail_account_scope" CHECK ("credentials"."space_id" IS NOT NULL OR ("credentials"."credential_type" = 'gmail_oauth' AND "credentials"."gmail_binding_id" IS NOT NULL));--> statement-breakpoint
-- Preserve the ID that authenticates each existing ciphertext.
UPDATE credentials k SET gmail_binding_id=c.id,space_id=NULL
  FROM gmail_connections c WHERE k.id=c.credential_id AND k.credential_type='gmail_oauth';--> statement-breakpoint
-- Keep every scoped connection ID and generation used by a rule, consent, or audit row.
WITH preferred AS (
  SELECT DISTINCT ON (owner_user_id,google_subject) owner_user_id,google_subject,credential_id
    FROM gmail_connections WHERE status='active'
    ORDER BY owner_user_id,google_subject,connected_at DESC,id
)
UPDATE gmail_connections c SET credential_id=p.credential_id
  FROM preferred p WHERE c.owner_user_id=p.owner_user_id AND c.google_subject=p.google_subject
    AND c.status='active' AND c.credential_id<>p.credential_id;--> statement-breakpoint
DELETE FROM credentials k WHERE k.credential_type='gmail_oauth' AND k.gmail_binding_id IS NOT NULL
  AND NOT EXISTS(SELECT 1 FROM gmail_connections c WHERE c.credential_id=k.id);


RESET search_path;

ALTER TABLE "gmail_read_audit_events" DROP CONSTRAINT "ck_gmail_read_audit_actor_owner";--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" DROP CONSTRAINT "ck_gmail_read_delegations_scope";--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" ALTER COLUMN "grantee_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" ALTER COLUMN "query_scope" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_gmail_read_delegations_project_live" ON "gmail_read_delegations" USING btree ("gmail_connection_id","project_id") WHERE status = 'active' AND grantee_user_id IS NULL;--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" ADD CONSTRAINT "ck_gmail_read_audit_actor_owner" CHECK ((operation = 'delegated_read' OR actor_user_id = owner_user_id) AND (operation = 'delegated_read') = (delegation_id IS NOT NULL));--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" ADD CONSTRAINT "ck_gmail_read_delegations_scope" CHECK ((grantee_user_id IS NULL AND query_scope IS NULL) OR (grantee_user_id IS NOT NULL AND query_scope IS NOT NULL AND length(btrim(query_scope)) > 0));

RESET search_path;

ALTER TABLE "gmail_read_delegations" ALTER COLUMN "proposal_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_read_delegations" ADD CONSTRAINT "ck_gmail_read_delegations_source" CHECK ("gmail_read_delegations"."proposal_id" IS NOT NULL OR "gmail_read_delegations"."grantee_user_id" IS NULL);

RESET search_path;

DROP INDEX "ix_deployment_job_events_job";--> statement-breakpoint
DROP INDEX "ix_evolution_bundle_members_proposal_id";--> statement-breakpoint
DROP INDEX "ix_information_digest_probe_runs_recent";--> statement-breakpoint
DROP INDEX "ix_plans_source_task_id";--> statement-breakpoint
DROP INDEX "ix_source_connectors_connector_key";--> statement-breakpoint
DROP INDEX "ix_source_providers_provider_key";--> statement-breakpoint
DROP INDEX "ix_project_folder_execution_configs_project_folder_id";

RESET search_path;

DROP INDEX "ix_run_events_run_id";--> statement-breakpoint
DROP INDEX "ix_host_thread_events_run_id";--> statement-breakpoint
CREATE INDEX "ix_run_events_run_event_index" ON "run_events" USING btree ("run_id","event_index");--> statement-breakpoint
CREATE INDEX "ix_host_thread_events_run_event_index" ON "host_thread_events" USING btree ("run_id","event_index");

RESET search_path;

CREATE TABLE "room_conversation_list_epochs" (
	"scope_key" varchar(80) PRIMARY KEY NOT NULL,
	"revision" uuid DEFAULT gen_random_uuid() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "agent_attention_source_revisions" (
	"backend_slot" integer PRIMARY KEY NOT NULL,
	"transaction_id" varchar(20) NOT NULL
);


RESET search_path;

-- rainver:maintenance
-- 0032 shipped a single UUID revision per Room scope and a global attention stamp.
-- Preserve each old Room revision as 32 hex digits on reserved slot 0. PostgreSQL
-- assigns positive slots to live writers; the previous app uses a different key.
ALTER TABLE "room_conversation_list_epochs" ADD COLUMN "backend_slot" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "room_conversation_list_epochs" ALTER COLUMN "backend_slot" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "room_conversation_list_epochs" ALTER COLUMN "revision" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "room_conversation_list_epochs" ALTER COLUMN "revision" SET DATA TYPE varchar(32)
  USING replace("revision"::text, '-', '');
--> statement-breakpoint
ALTER TABLE "room_conversation_list_epochs" DROP CONSTRAINT "room_conversation_list_epochs_pkey",
  ADD CONSTRAINT "room_conversation_list_epochs_scope_key_backend_slot_pk" PRIMARY KEY("scope_key", "backend_slot");
--> statement-breakpoint
-- Preserve existing attention stamps under the global scope.
ALTER TABLE "agent_attention_source_revisions" ADD COLUMN "scope_key" varchar(80) DEFAULT 'global' NOT NULL;
--> statement-breakpoint
ALTER TABLE "agent_attention_source_revisions" DROP CONSTRAINT "agent_attention_source_revisions_pkey",
  ADD CONSTRAINT "agent_attention_source_revisions_pkey" PRIMARY KEY("scope_key", "backend_slot");
--> statement-breakpoint
-- PostgreSQL gives concurrent sessions distinct reusable backend slots. Validate the
-- session hint before using it, including across pool reuse or a changed setting.
CREATE FUNCTION public.rainver_projection_writer_slot() RETURNS integer
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  hint text := current_setting('rainver.projection_backend_slot', true);
  slot integer;
BEGIN
  IF hint ~ '^[0-9]{1,8}$' THEN
    slot := hint::integer;
    IF pg_stat_get_backend_pid(slot) = pg_backend_pid() THEN RETURN slot; END IF;
  END IF;
  SELECT id INTO STRICT slot FROM pg_stat_get_backend_idset() id
   WHERE pg_stat_get_backend_pid(id) = pg_backend_pid();
  PERFORM set_config('rainver.projection_backend_slot', slot::text, false);
  RETURN slot;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.rainver_attention_source_changed() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  scopes text[];
  prefix text;
  source_column text;
  previous text := '';
  slot integer;
  stamp text;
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
  INSERT INTO public.agent_attention_source_revisions AS revision (scope_key,backend_slot,transaction_id)
    SELECT DISTINCT key,slot,stamp FROM unnest(scopes) AS s(key)
    ON CONFLICT (scope_key,backend_slot) DO UPDATE SET transaction_id=excluded.transaction_id
    WHERE revision.transaction_id<>excluded.transaction_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Dependency tables of AgentAttentionRepository.facts(), including ACL, Room audience,
-- workspace contributors, project folder and oversight subqueries. TRUNCATE has no row events.
DO $$
DECLARE
  source text;
  columns_used text;
  discriminator text;
  selected_value text;
  selected_updates text;
  trigger_fn text := 'FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed()';
  row_fn text := 'EXECUTE FUNCTION public.rainver_attention_source_changed()';
BEGIN
  FOREACH source IN ARRAY ARRAY[
    'agent_attention_read_states','agent_run_group_members','agent_run_groups','agents',
    'authorization_requests','automation_runs','automations','autonomy_candidates','content_access_grants',
    'execution_workspace_runs','execution_workspaces','hosts','jobs','messages','plan_node_runs',
    'plan_nodes','plan_versions','plans','project_folders','project_members','project_work_events',
    'projects','proposals','room_conversation_audience_members','room_conversation_audiences',
    'room_user_members','rooms','run_attempts','run_delegations','run_events','runs','sessions',
    'space_memberships','spaces','task_merges','task_runs','tasks','workflow_execution_node_runs',
    'workflow_execution_nodes','workflow_executions','workspace_change_sets'
  ] LOOP
    EXECUTE format('CREATE TRIGGER attention_source_truncate AFTER TRUNCATE ON public.%I %s', source, trigger_fn);
    discriminator := CASE source WHEN 'run_events' THEN 'event_type' WHEN 'jobs' THEN 'job_type'
                                 WHEN 'project_work_events' THEN 'event_kind' END;
    IF discriminator IS NOT NULL THEN
      selected_value := CASE source WHEN 'run_events' THEN 'chat_completed' WHEN 'jobs' THEN 'room_delegation_completion_retry'
                                    WHEN 'project_work_events' THEN 'task.merge_blocked' END;
      selected_updates := CASE source WHEN 'run_events' THEN 'space_id,run_id,event_type,event_index,status'
                            WHEN 'jobs' THEN 'space_id,job_type,status,payload_json'
                            ELSE 'space_id,subject_id,event_kind,data_json,created_at' END;
      EXECUTE format('CREATE TRIGGER attention_source_insert AFTER INSERT ON public.%I FOR EACH ROW WHEN (NEW.%I=%L) %s',
        source,discriminator,selected_value,row_fn);
      EXECUTE format('CREATE TRIGGER attention_source_delete AFTER DELETE ON public.%I FOR EACH ROW WHEN (OLD.%I=%L) %s',
        source,discriminator,selected_value,row_fn);
      EXECUTE format('CREATE TRIGGER attention_source_update AFTER UPDATE OF %s ON public.%I FOR EACH ROW WHEN (NEW.%I=%L OR OLD.%I=%L) %s',
        selected_updates,source,discriminator,selected_value,discriminator,selected_value,row_fn);
      CONTINUE;
    END IF;
    EXECUTE format('CREATE TRIGGER attention_source_insert AFTER INSERT ON public.%I REFERENCING NEW TABLE AS attention_changed_rows %s', source,trigger_fn);
    EXECUTE format('CREATE TRIGGER attention_source_delete AFTER DELETE ON public.%I REFERENCING OLD TABLE AS attention_changed_rows %s', source,trigger_fn);
    -- Heartbeats and token reports do not alter a Run, attempt or Host's projected authority or display.
    columns_used := CASE source
      WHEN 'hosts' THEN 'id,kind,owner_user_id'
      WHEN 'run_attempts' THEN 'id,space_id,run_id,attempt_number,ended_at'
      WHEN 'runs' THEN 'id,space_id,execution_kind,agent_id,status,owner_user_id,instructed_by_user_id,project_id,session_id,parent_run_id,root_run_id,cause_run_id,delegation_id,trigger_origin,run_role,run_group_id,created_at,started_at,ended_at,runtime_key,contract_snapshot_json,model_override_json,error_json,project_folder_id,visibility,access_level,permission_snapshot_json,context_taint_json'
    END;
    IF columns_used IS NULL THEN
      EXECUTE format('CREATE TRIGGER attention_source_update AFTER UPDATE ON public.%I REFERENCING OLD TABLE AS attention_previous_rows NEW TABLE AS attention_changed_rows %s',source,trigger_fn);
    ELSE
      EXECUTE format('CREATE TRIGGER attention_source_update AFTER UPDATE OF %s ON public.%I FOR EACH ROW %s',columns_used,source,row_fn);
    END IF;
  END LOOP;
  CREATE TRIGGER attention_wait_output AFTER UPDATE OF output_json ON public.runs FOR EACH ROW
    WHEN (ROW(OLD.output_json->'waiting_for_quota' IS NOT NULL,OLD.output_json->'waiting_for_turn' IS NOT NULL,
              OLD.output_json->'waiting_for_results'->>'scope',OLD.output_json->'waiting_for_results'->'depends_on_run_ids')
          IS DISTINCT FROM
          ROW(NEW.output_json->'waiting_for_quota' IS NOT NULL,NEW.output_json->'waiting_for_turn' IS NOT NULL,
              NEW.output_json->'waiting_for_results'->>'scope',NEW.output_json->'waiting_for_results'->'depends_on_run_ids'))
    EXECUTE FUNCTION public.rainver_attention_source_changed();
END;
$$;
--> statement-breakpoint
-- A maintenance TRUNCATE must not restore the empty vector an initial reader observed.
CREATE TRIGGER attention_revision_truncate AFTER TRUNCATE ON public.agent_attention_source_revisions
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
-- No parent reads or locks on the write path. Both a writer and a Room reader
-- name the same stable session / Run group bucket even across a concurrent move.
CREATE FUNCTION rainver_conversation_activity_scope(space varchar, entity varchar) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog, public, pg_temp
AS $$ SELECT 'activity:' || space || ':' || (abs(hashtext(entity)::bigint) % 128)::text $$;
--> statement-breakpoint
CREATE FUNCTION rainver_conversation_epoch_scopes(kind text, changed anyelement)
RETURNS text[] LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN
  CASE kind
    WHEN 'global' THEN RETURN ARRAY['global'];
    WHEN 'space_id' THEN RETURN ARRAY['space:' || changed.id];
    WHEN 'space' THEN RETURN ARRAY['space:' || changed.space_id];
    WHEN 'room_id' THEN RETURN ARRAY['room:' || changed.id];
    WHEN 'room' THEN RETURN ARRAY['room:' || changed.room_id];
    WHEN 'session' THEN RETURN ARRAY[public.rainver_conversation_activity_scope(changed.space_id,changed.session_id)];
    WHEN 'run' THEN RETURN ARRAY[public.rainver_conversation_activity_scope(changed.space_id,changed.session_id),
                                 public.rainver_conversation_activity_scope(changed.space_id,changed.run_group_id)];
  END CASE;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION rainver_touch_conversation_epochs() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE
  before_keys text[] := '{}';
  after_keys text[] := '{}';
BEGIN
  IF TG_OP='TRUNCATE' THEN
    after_keys := ARRAY['global'];
  ELSE
    IF TG_OP<>'INSERT' THEN before_keys := rainver_conversation_epoch_scopes(TG_ARGV[0], OLD); END IF;
    IF TG_OP<>'DELETE' THEN after_keys := rainver_conversation_epoch_scopes(TG_ARGV[0], NEW); END IF;
  END IF;
  INSERT INTO room_conversation_list_epochs(scope_key, backend_slot, revision)
    SELECT key, public.rainver_projection_writer_slot(), pg_current_xact_id()::text
    FROM (SELECT DISTINCT key FROM unnest(before_keys || after_keys) key WHERE key IS NOT NULL) touched
    ON CONFLICT (scope_key, backend_slot) DO UPDATE SET revision=EXCLUDED.revision
      WHERE room_conversation_list_epochs.revision IS DISTINCT FROM EXCLUDED.revision;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
-- Only columns used by the list's projection, audience, and room/Project access gates.
-- Access and per-viewer content are still checked before a result is returned.
DO $$
DECLARE watched record;
BEGIN
  FOR watched IN SELECT * FROM (VALUES
    ('users','global','id,status,display_name'),
    ('spaces','space_id','id,type'),
    ('projects','space','id,space_id,owner_user_id,deleted_at'),
    ('space_memberships','space','space_id,user_id,status'),
    ('project_members','space','space_id,project_id,user_id,status'),
    ('rooms','room_id','id,space_id,project_id,is_mainline,status'),
    ('room_user_members','room','space_id,room_id,user_id,status'),
    ('sessions','room','id,space_id,room_id,project_id,title,status,head_message_id,created_at,updated_at,deleted_at,purged_at'),
    ('room_conversation_audiences','room','space_id,room_id,session_id'),
    ('room_conversation_audience_members','session','space_id,session_id,user_id'),
    ('messages','session','id,space_id,session_id,role,created_at,path_depth,branch_path,metadata_json'),
    ('runs','run','space_id,session_id,run_group_id,execution_kind,status'),
    ('agent_run_groups','session','id,space_id,session_id'),
    ('room_queued_messages','session','space_id,session_id'),
    ('conversation_folder_access_grants','session','space_id,session_id'),
    ('host_threads','session','space_id,session_id,vendor_session_id'),
    ('conversation_execution_contexts','session','space_id,session_id,dispatch_lock_id')
  ) AS changes(relation,kind,columns)
  LOOP
    EXECUTE format('CREATE TRIGGER room_conversation_list_changed AFTER INSERT OR DELETE OR UPDATE OF %s ON %I FOR EACH ROW EXECUTE FUNCTION rainver_touch_conversation_epochs(%L)',
                    watched.columns,watched.relation,watched.kind);
    EXECUTE format('CREATE TRIGGER room_conversation_list_truncated AFTER TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION rainver_touch_conversation_epochs()',watched.relation);
  END LOOP;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER room_conversation_list_epochs_truncated AFTER TRUNCATE ON room_conversation_list_epochs
  FOR EACH STATEMENT EXECUTE FUNCTION rainver_touch_conversation_epochs();


RESET search_path;

-- rainver:maintenance
-- Offline only (ADR 0016 §10): the release before this one still writes Host
-- uploads while it runs, so its server must be stopped before the duplicate
-- rewrite and the unique index below, and Host daemons below 0.4.11 are not
-- admitted afterwards (their reconnect replays delivery copies by older rules).
ALTER TABLE "host_thread_events" ADD COLUMN "launch_id" varchar(36);--> statement-breakpoint
-- A replay a server answered before it could see a retyped output may have
-- stored a second copy of the same launch's file. Keep the first row as the
-- uploader's record; a later copy keeps its row, content and Task links and
-- only gives up the source key (kept as `replayed_source_filename`), so the
-- index below can hold. Nothing is deleted.
WITH ranked AS (
  SELECT id, row_number() OVER (
           PARTITION BY run_id, metadata_json->>'launch_id', metadata_json->>'source_filename'
           ORDER BY created_at ASC, id ASC) AS position
    FROM "artifacts"
   WHERE metadata_json->>'source_filename' IS NOT NULL AND metadata_json->>'launch_id' IS NOT NULL
)
UPDATE "artifacts" a
   SET metadata_json = (a.metadata_json - 'source_filename')
         || jsonb_build_object('replayed_source_filename', a.metadata_json->'source_filename')
  FROM ranked
 WHERE ranked.id = a.id AND ranked.position > 1;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_artifacts_host_output_source" ON "artifacts" USING btree ("run_id",(metadata_json->>'launch_id'),(metadata_json->>'source_filename')) WHERE metadata_json->>'source_filename' IS NOT NULL AND metadata_json->>'launch_id' IS NOT NULL;

RESET search_path;

ALTER TABLE "project_agent_links" ADD COLUMN "conversation_default_json" jsonb;

RESET search_path;

ALTER TABLE "runs" ADD COLUMN "status_version" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- A Run's status version is owned by the database: every status change (any
-- writer, including a failed Run requeued under the same id or a review hold
-- resumed) bumps it under the row lock, and no writer can set it directly. Two
-- reads of one Run are then ordered by its state, never by arrival or clock.
CREATE FUNCTION public.rainver_run_status_version() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.status_version := OLD.status_version
    + CASE WHEN NEW.status IS DISTINCT FROM OLD.status THEN 1 ELSE 0 END;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER runs_status_version BEFORE UPDATE ON public.runs FOR EACH ROW
  WHEN (NEW.status IS DISTINCT FROM OLD.status OR NEW.status_version IS DISTINCT FROM OLD.status_version)
  EXECUTE FUNCTION public.rainver_run_status_version();
--> statement-breakpoint
-- The attention projection now reads status_version. It only changes together with
-- status, which this trigger already watches; listing it keeps every projected
-- column covered by an attention source trigger.
DROP TRIGGER attention_source_update ON public.runs;
--> statement-breakpoint
CREATE TRIGGER attention_source_update AFTER UPDATE OF id,space_id,execution_kind,agent_id,status,status_version,owner_user_id,instructed_by_user_id,project_id,session_id,parent_run_id,root_run_id,cause_run_id,delegation_id,trigger_origin,run_role,run_group_id,created_at,started_at,ended_at,runtime_key,contract_snapshot_json,model_override_json,error_json,project_folder_id,visibility,access_level,permission_snapshot_json,context_taint_json
  ON public.runs FOR EACH ROW EXECUTE FUNCTION public.rainver_attention_source_changed();


RESET search_path;

ALTER TABLE "content_egress_records" DROP CONSTRAINT "ck_content_egress_records_target";--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD COLUMN "target_run_id" varchar(36);--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "content_egress_records_target_run_space_fkey" FOREIGN KEY ("target_run_id","target_personal_space_id") REFERENCES "public"."runs"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "uq_content_egress_records_run_space" UNIQUE("target_run_id","source_space_id");--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "ck_content_egress_records_target" CHECK ((
    ("content_egress_records"."target_artifact_id" IS NOT NULL AND "content_egress_records"."disclosure_id" IS NOT NULL AND "content_egress_records"."target_wechat_receipt_id" IS NULL AND "content_egress_records"."target_run_id" IS NULL)
    OR ("content_egress_records"."target_artifact_id" IS NULL AND "content_egress_records"."disclosure_id" IS NULL AND "content_egress_records"."target_wechat_receipt_id" IS NOT NULL AND "content_egress_records"."target_run_id" IS NULL)
    OR ("content_egress_records"."target_artifact_id" IS NULL AND "content_egress_records"."disclosure_id" IS NULL AND "content_egress_records"."target_wechat_receipt_id" IS NULL AND "content_egress_records"."target_run_id" IS NOT NULL)
  ));

RESET search_path;

ALTER TABLE "source_connections" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A connection's read and egress policy has a grant generation: every change of who may read it, where its
-- content may go or whether it is live advances `access_revision`, by any writer. Content released under one
-- revision is continued only while the connection is still at it (a revocation followed by a re-grant is not).
CREATE FUNCTION public.rainver_source_connection_access_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.access_revision := OLD.access_revision + 1;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER source_connections_access_revision BEFORE UPDATE ON public.source_connections FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.status, OLD.deleted_at,
            OLD.consent_json, OLD.policy_json)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.status, NEW.deleted_at,
            NEW.consent_json, NEW.policy_json))
  EXECUTE FUNCTION public.rainver_source_connection_access_revision();


RESET search_path;

ALTER TABLE "artifacts" ADD COLUMN "lineage_revision" integer DEFAULT 0 NOT NULL;-- An Artifact's Source lineage is also given by rows that name it: a Source item whose raw, Reader or summary
-- document it is, a Source snapshot stored in it, a provenance link targeting it, and the research Operation,
-- report or workflow node Run that produced it. Every writer of such an edge advances `lineage_revision` on the
-- Artifacts it names, in its own transaction, so a reader holding an Artifact `FOR SHARE` serializes with the
-- writer: the writer waits for the reader's commit, and a REPEATABLE READ reader whose snapshot predates the
-- edge fails with 40001 instead of releasing the Artifact under its earlier lineage. Rows are taken in id order.
CREATE FUNCTION public.rainver_bump_artifact_lineage(p_space varchar, p_ids varchar[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.artifacts a SET lineage_revision = a.lineage_revision + 1
    FROM (SELECT id FROM public.artifacts WHERE space_id = p_space AND id = ANY(p_ids) ORDER BY id FOR NO KEY UPDATE) locked
   WHERE a.space_id = p_space AND a.id = locked.id;
END;
$$;--> statement-breakpoint
CREATE FUNCTION public.rainver_source_item_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY[NEW.raw_artifact_id, NEW.extracted_artifact_id, NEW.summary_artifact_id]::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER source_items_artifact_lineage AFTER INSERT OR UPDATE OF raw_artifact_id, extracted_artifact_id, summary_artifact_id, space_id
  ON public.source_items FOR EACH ROW EXECUTE FUNCTION public.rainver_source_item_artifact_lineage();--> statement-breakpoint
CREATE FUNCTION public.rainver_source_snapshot_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY[NEW.artifact_id]::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER source_snapshots_artifact_lineage AFTER INSERT OR UPDATE OF artifact_id, space_id
  ON public.source_snapshots FOR EACH ROW EXECUTE FUNCTION public.rainver_source_snapshot_artifact_lineage();--> statement-breakpoint
CREATE FUNCTION public.rainver_provenance_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY[NEW.target_id]::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER provenance_links_artifact_lineage AFTER INSERT OR UPDATE OF target_type, target_id, source_type, source_id, evidence_json, space_id
  ON public.provenance_links FOR EACH ROW WHEN (NEW.target_type = 'artifact')
  EXECUTE FUNCTION public.rainver_provenance_artifact_lineage();--> statement-breakpoint
CREATE FUNCTION public.rainver_research_report_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id,
    ARRAY[NEW.archive_artifact_id, NEW.evidence_matrix_artifact_id, NEW.integrity_artifact_id]::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER project_research_reports_artifact_lineage
  AFTER INSERT OR UPDATE OF archive_artifact_id, evidence_matrix_artifact_id, integrity_artifact_id, operation_id, project_id, space_id
  ON public.project_research_reports FOR EACH ROW EXECUTE FUNCTION public.rainver_research_report_artifact_lineage();--> statement-breakpoint
-- A research Operation's read items, channels, synthesis Run and recorded Artifacts are the lineage of every
-- Artifact it produced (`researchArtifactOriginSql`): a change to any of them advances all of those Artifacts.
CREATE FUNCTION public.rainver_research_operation_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  synthesis varchar[] := ARRAY[NEW.progress_json->>'synthesis_run_id']::varchar[];
  recorded jsonb := CASE WHEN jsonb_typeof(NEW.progress_json->'artifact_ids') = 'array' THEN NEW.progress_json->'artifact_ids' ELSE '[]'::jsonb END;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    synthesis := synthesis || (OLD.progress_json->>'synthesis_run_id')::varchar;
    IF jsonb_typeof(OLD.progress_json->'artifact_ids') = 'array' THEN recorded := recorded || (OLD.progress_json->'artifact_ids'); END IF;
  END IF;
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY(
    SELECT unnest(ARRAY[r.archive_artifact_id, r.evidence_matrix_artifact_id, r.integrity_artifact_id])
      FROM public.project_research_reports r WHERE r.space_id = NEW.space_id AND r.operation_id = NEW.id
    UNION SELECT a.id FROM public.artifacts a WHERE a.space_id = NEW.space_id AND a.run_id = ANY(synthesis)
    UNION SELECT a.id FROM public.artifacts a
      JOIN public.workflow_execution_node_runs nr ON nr.space_id = a.space_id AND nr.run_id = a.run_id
      JOIN public.workflow_execution_nodes n ON n.id = nr.node_id AND n.space_id = nr.space_id
      JOIN public.workflow_executions e ON e.id = n.execution_id AND e.space_id = n.space_id
     WHERE a.space_id = NEW.space_id AND e.research_operation_id = NEW.id
    UNION SELECT jsonb_array_elements_text(recorded)
  )::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER project_operations_research_artifact_lineage_insert AFTER INSERT ON public.project_operations
  FOR EACH ROW WHEN (NEW.research_call_json IS NOT NULL)
  EXECUTE FUNCTION public.rainver_research_operation_artifact_lineage();--> statement-breakpoint
CREATE TRIGGER project_operations_research_artifact_lineage_update AFTER UPDATE OF progress_json, research_call_json, space_id ON public.project_operations
  FOR EACH ROW WHEN ((NEW.research_call_json IS NOT NULL OR OLD.research_call_json IS NOT NULL) AND ROW(
      OLD.research_call_json IS NULL, OLD.research_call_json->'scope'->'source_channel_ids', OLD.progress_json->'source_item_ids',
      OLD.progress_json->'channel_ids', OLD.progress_json->'artifact_ids', OLD.progress_json->'synthesis_run_id', OLD.space_id)
    IS DISTINCT FROM ROW(
      NEW.research_call_json IS NULL, NEW.research_call_json->'scope'->'source_channel_ids', NEW.progress_json->'source_item_ids',
      NEW.progress_json->'channel_ids', NEW.progress_json->'artifact_ids', NEW.progress_json->'synthesis_run_id', NEW.space_id))
  EXECUTE FUNCTION public.rainver_research_operation_artifact_lineage();--> statement-breakpoint
-- A workflow node Run of a research execution makes that Run's Artifacts the Operation's output.
CREATE FUNCTION public.rainver_research_node_run_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY(
    SELECT a.id FROM public.artifacts a
      JOIN public.workflow_execution_nodes n ON n.id = NEW.node_id AND n.space_id = NEW.space_id
      JOIN public.workflow_executions e ON e.id = n.execution_id AND e.space_id = n.space_id
     WHERE a.space_id = NEW.space_id AND a.run_id = NEW.run_id AND e.research_operation_id IS NOT NULL
  )::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_execution_node_runs_artifact_lineage AFTER INSERT OR UPDATE OF node_id, run_id, space_id
  ON public.workflow_execution_node_runs FOR EACH ROW EXECUTE FUNCTION public.rainver_research_node_run_artifact_lineage();--> statement-breakpoint
CREATE FUNCTION public.rainver_research_execution_artifact_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM public.rainver_bump_artifact_lineage(NEW.space_id, ARRAY(
    SELECT a.id FROM public.artifacts a
      JOIN public.workflow_execution_node_runs nr ON nr.space_id = a.space_id AND nr.run_id = a.run_id
      JOIN public.workflow_execution_nodes n ON n.id = nr.node_id AND n.space_id = nr.space_id
     WHERE a.space_id = NEW.space_id AND n.execution_id = NEW.id
  )::varchar[]);
  RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER workflow_executions_research_artifact_lineage AFTER UPDATE OF research_operation_id ON public.workflow_executions
  FOR EACH ROW WHEN (OLD.research_operation_id IS DISTINCT FROM NEW.research_operation_id)
  EXECUTE FUNCTION public.rainver_research_execution_artifact_lineage();


RESET search_path;

ALTER TABLE "runs" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Run's read policy has a grant generation: every change of its Space, Project, owner, visibility or access
-- level advances `access_revision`, by any writer (`content.access.update` among them). A Run's text released to
-- a model under one revision is continued only while the Run is still at it, so a revocation followed by a
-- re-grant (a visibility narrowed and widened again) stops the continuation. Status and output writes leave it.
CREATE FUNCTION public.rainver_run_access_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.access_revision := OLD.access_revision + 1;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER runs_access_revision BEFORE UPDATE ON public.runs FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

CREATE SEQUENCE "public"."content_access_grant_revision_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "content_access_grants" ADD COLUMN "access_revision" bigint DEFAULT nextval('content_access_grant_revision_seq'::regclass) NOT NULL;--> statement-breakpoint
-- A grant row's revision: a value of one sequence drawn on insert (the column default) and on every update, so
-- a revocation, a re-grant (the formal upsert keeps the row's id) and any rewrite give the row a value no earlier
-- state of any grant had, within one millisecond too. A Run's text released to a model is pinned to the reader's
-- grant by it (`personalSourceRelease`, `runRootGrants`) and is continued only while the grant is still at it.
CREATE FUNCTION public.rainver_content_access_grant_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.access_revision := nextval('public.content_access_grant_revision_seq'::regclass);
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER content_access_grants_access_revision BEFORE UPDATE ON public.content_access_grants FOR EACH ROW
  EXECUTE FUNCTION public.rainver_content_access_grant_revision();


RESET search_path;

ALTER TABLE "artifacts" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_snapshots" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- An Artifact's and a Source snapshot's read policy have a grant generation, like a Run's (migration 0038, whose
-- function this reuses): every change of the columns their read gate or body depends on advances
-- `access_revision`, by any writer (`content.access.update`, an evidence matrix or report Archive rewritten in
-- place). A Run's text released to a model with such an object as its input is continued only while the object is
-- still at the revision it was released under, so a revocation followed by a re-grant, or a body replaced in place,
-- stops the continuation. Lineage, title and metadata-only writes leave it.
CREATE TRIGGER artifacts_access_revision BEFORE UPDATE ON public.artifacts FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.run_id, OLD.content, OLD.storage_path)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.run_id, NEW.content, NEW.storage_path))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER source_snapshots_access_revision BEFORE UPDATE ON public.source_snapshots FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.source_item_id, OLD.connection_id, OLD.artifact_id, OLD.content_hash)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.source_item_id, NEW.connection_id, NEW.artifact_id, NEW.content_hash))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

-- An Artifact rewritten in place carries, in its metadata, the proof of which version a Run was given: an evidence
-- matrix the Source connections it names (`source_connection_ids`, frozen with its digest on the synthesis Run), a
-- report Archive the critique settlement's append (`critique_limitations`: the critique Run, the digests and the
-- revisions before and after). A write of either is a change of the version a Run's text is attributed to, so it
-- advances `access_revision` like a body write (migration 0040): a retained context released under the earlier
-- revision is not continued. Only the formal append itself is recognised as the version it was made to
-- (`personalSourceRelease.ts`, `appendedFromSql`). Title, lineage and every other metadata write still leave it.
DROP TRIGGER artifacts_access_revision ON public.artifacts;--> statement-breakpoint
CREATE TRIGGER artifacts_access_revision BEFORE UPDATE ON public.artifacts FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.run_id, OLD.content, OLD.storage_path,
            OLD.metadata_json->'critique_limitations',
            CASE WHEN OLD.artifact_type='evidence_matrix' THEN OLD.metadata_json->'source_connection_ids' END)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.run_id, NEW.content, NEW.storage_path,
            NEW.metadata_json->'critique_limitations',
            CASE WHEN NEW.artifact_type='evidence_matrix' THEN NEW.metadata_json->'source_connection_ids' END))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "activity_records" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "space_object_project_shares" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "imported_sessions" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "extracted_evidence" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "space_objects" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "memory_entries" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_items" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint-- The objects a Proposal's text may name as its direct provenance (a Note or other Space object, a Memory entry,
-- extracted evidence, an Activity, an imported conversation) and a Source item have a grant generation, like a
-- Run's, an Artifact's and a snapshot's (migrations 0038 and 0040, whose function this reuses): every change of the
-- columns their read gate (or, where named, their body) depends on advances `access_revision`, by any writer. Text
-- released to a model with such an object as its input is continued only while the object is still at the revision
-- it was released under, so a revocation followed by a re-grant (a visibility narrowed and widened again, a Project
-- share revoked and restored on the same row) stops the continuation. Title, index and processing writes leave it, and so
-- does a Source item's new capture or Reader version (its body is judged by its own gate and lineage, not pinned).
CREATE TRIGGER space_objects_access_revision BEFORE UPDATE ON public.space_objects FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.primary_project_id, OLD.project_folder_id, OLD.archived_at, OLD.deleted_at)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.primary_project_id, NEW.project_folder_id, NEW.archived_at, NEW.deleted_at))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER space_object_project_shares_access_revision BEFORE UPDATE ON public.space_object_project_shares FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.object_id, OLD.project_id, OLD.revoked_at)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.object_id, NEW.project_id, NEW.revoked_at))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER memory_entries_access_revision BEFORE UPDATE ON public.memory_entries FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.scope_type, OLD.owner_user_id, OLD.subject_user_id, OLD.agent_id, OLD.project_id, OLD.visibility, OLD.access_level, OLD.sensitivity_level, OLD.status, OLD.deleted_at, OLD.content)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.scope_type, NEW.owner_user_id, NEW.subject_user_id, NEW.agent_id, NEW.project_id, NEW.visibility, NEW.access_level, NEW.sensitivity_level, NEW.status, NEW.deleted_at, NEW.content))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER extracted_evidence_access_revision BEFORE UPDATE ON public.extracted_evidence FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.status, OLD.deleted_at, OLD.source_item_id, OLD.artifact_id, OLD.content_hash)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.status, NEW.deleted_at, NEW.source_item_id, NEW.artifact_id, NEW.content_hash))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER activity_records_access_revision BEFORE UPDATE ON public.activity_records FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.project_id, OLD.project_folder_id, OLD.activity_type, OLD.source_run_id, OLD.discarded_at, OLD.content)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.project_id, NEW.project_folder_id, NEW.activity_type, NEW.source_run_id, NEW.discarded_at, NEW.content))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER imported_sessions_access_revision BEFORE UPDATE ON public.imported_sessions FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.project_id, OLD.project_folder_id)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.project_id, NEW.project_folder_id))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
CREATE TRIGGER source_items_access_revision BEFORE UPDATE ON public.source_items FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.connection_id, OLD.deleted_at)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.connection_id, NEW.deleted_at))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

-- An Activity read as the internal origin of a normalized Source copy (`readableInternalOrigins`) is withdrawn when it
-- is archived or fails, so crossing into or out of those statuses is a change its read gate depends on: it advances
-- `access_revision` like the columns migration 0042 named. Text released from evidence derived from the Activity is
-- then not continued after the Activity was archived and brought back. Other status moves (pending → processed) leave it.
DROP TRIGGER activity_records_access_revision ON public.activity_records;--> statement-breakpoint
CREATE TRIGGER activity_records_access_revision BEFORE UPDATE ON public.activity_records FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.project_id, OLD.project_folder_id, OLD.activity_type, OLD.source_run_id, OLD.discarded_at, OLD.content, OLD.status IN ('archived', 'failed'))
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.project_id, NEW.project_folder_id, NEW.activity_type, NEW.source_run_id, NEW.discarded_at, NEW.content, NEW.status IN ('archived', 'failed')))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "source_channel_user_subscriptions" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A reader's subscription to a Source channel has a grant generation, like a connection's (migration 0036) and a
-- content grant's (0039), reusing migration 0038's function: every change of the columns the Source read gates read
-- of it — its Space, channel, reader and status — advances `access_revision`, by any writer. Extracted evidence whose
-- delivery only a live subscription admits is continued only while that subscription is still at the revision it was
-- released under, so unsubscribing and subscribing again (the formal writer keeps the row's id, and `updated_at` is
-- the writer's millisecond clock) stops the continuation. Library, digest and notification writes leave it.
CREATE TRIGGER source_channel_user_subscriptions_access_revision BEFORE UPDATE ON public.source_channel_user_subscriptions FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.source_channel_id, OLD.user_id, OLD.status)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.source_channel_id, NEW.user_id, NEW.status))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "source_channels" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Source channel has a grant generation, like a reader's subscription to it (migration 0044), reusing migration
-- 0038's function: every change of what the Source read gates read of it — its Space, its connection, and whether it
-- is archived (the gates admit a reader through an active or paused channel alike) — advances `access_revision`, by
-- any writer. The formal `source.channel.update` may archive a channel and bring it back while its connection stays
-- active: the channel id, the reader's subscription and its windows are then all as they were, but evidence a
-- subscription or window on the channel admitted was not readable in between. Such evidence is continued only while
-- the channel is still at the revision it was released under. Pausing or resuming it, and a rename, schedule or query
-- change, leave it.
CREATE TRIGGER source_channels_access_revision BEFORE UPDATE ON public.source_channels FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.source_connection_id, OLD.status = 'archived')
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.source_connection_id, NEW.status = 'archived'))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "official_plugin_enablements" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "source_channel_user_subscriptions" ADD COLUMN "library_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Space's or person's plugin enablement has a grant generation, like a Source subscription (migration 0044), reusing
-- migration 0038's function: every change of what a plugin's admission reads of it — its scope, plugin and whether it
-- is enabled — advances `access_revision`, by any writer. The formal enable/disable (`upsertEnablement`) keeps the row's
-- id and stamps `updated_at` with the writer's millisecond clock, so a disable and re-enable within one millisecond left
-- the row looking unchanged. A plugin's Agent role a model context received through a Project is continued only while
-- each enablement its offer read is at the revision it was released under. Visibility and settings writes leave it.
CREATE TRIGGER official_plugin_enablements_access_revision BEFORE UPDATE ON public.official_plugin_enablements FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.user_id, OLD.plugin_id, OLD.enabled)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.user_id, NEW.plugin_id, NEW.enabled))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
-- A reader's subscription also has a Library generation: every change of what the Library's listing gate reads of it
-- beyond its status — its Space, channel, reader and whether the Library lists its items (`library_enabled`) — advances
-- `library_revision`, by any writer. Subscribing and unsubscribing leave it (`access_revision` follows those), so a
-- Source item the Library delivered from a subscription window keeps its generation when that window closes normally,
-- while turning the Library off and on again (within one millisecond too) is a new one.
CREATE FUNCTION public.rainver_library_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.library_revision := OLD.library_revision + 1;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER source_channel_user_subscriptions_library_revision BEFORE UPDATE ON public.source_channel_user_subscriptions FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.source_channel_id, OLD.user_id, OLD.library_enabled)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.source_channel_id, NEW.user_id, NEW.library_enabled))
  EXECUTE FUNCTION public.rainver_library_revision();


RESET search_path;

-- A Web personal Assistant Run's content egress record (one per Run and source Space) gathers every later delivery of
-- that Run from the Space; `notification_enabled` keeps the setting of its first one. Each delivery is kept with the
-- account read receipt that released it, the Space's egress notification setting it was released under and its
-- pointers, so a setting changed between two deliveries of one Run is recorded for each. Earlier records keep none:
-- which of their deliveries were announced was not recorded, so nothing is backfilled.
ALTER TABLE "content_egress_records" ADD COLUMN "deliveries_json" jsonb DEFAULT '[]'::jsonb NOT NULL;

RESET search_path;

ALTER TABLE "tasks" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Task's read policy has a grant generation, like a Run's and a Space object's (migrations 0038 and 0042, whose
-- function this reuses): every change of the columns its read gate depends on advances `access_revision`, by any
-- writer (`content.access.update` among them). A Task given to a model, and a Task–Inquiry link through it, is
-- continued only while the Task is still at the revision it was given under, so a share withdrawn and restored
-- (space_shared narrowed to private and widened again) or a deletion undone stops the continuation even for a reader
-- who holds no grant row of their own. Status, title, Board and assignment writes leave it.
CREATE TRIGGER tasks_access_revision BEFORE UPDATE ON public.tasks FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.project_folder_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.deleted_at)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.project_folder_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.deleted_at))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "reader_annotations" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Reader annotation's read policy has a grant generation, like a Space object's and a Task's (migrations 0042 and
-- 0048, whose function this reuses): every change of the columns its read gate depends on advances `access_revision`,
-- by any writer. An annotation given to the personal Assistant's model (`reader.documents.annotations`) is continued
-- only while it is still at the revision it was given under, so a removal, a share narrowed and widened again or a
-- document moved stops the continuation. Its quote, label, colour and anchor writes leave it.
CREATE TRIGGER reader_annotations_access_revision BEFORE UPDATE ON public.reader_annotations FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.project_id, OLD.document_type, OLD.document_id, OLD.owner_user_id, OLD.visibility, OLD.access_level, OLD.status)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.project_id, NEW.document_type, NEW.document_id, NEW.owner_user_id, NEW.visibility, NEW.access_level, NEW.status))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

ALTER TABLE "reader_annotations" ADD COLUMN "body_version_json" jsonb;--> statement-breakpoint
-- The Source item body version a Reader annotation's quote was taken on, proven by the server when the quote was
-- written (its extracted Artifact, a snapshot fallback's Artifact, or the item's excerpt). No backfill: an existing
-- annotation's version cannot be proven now, so it stays NULL and its quote is never given to the personal Assistant's
-- model (`reader.documents.annotations` withholds it as unverifiable).
ALTER TABLE "reader_annotations" ADD CONSTRAINT "ck_reader_annotations_body_version_json" CHECK (body_version_json IS NULL OR jsonb_typeof(body_version_json) = 'object'::text);


RESET search_path;

ALTER TABLE "source_items" ADD COLUMN "excerpt_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Source item's excerpt is overwritten in place by several writers (capture, custom Sources, document processing).
-- Its revision advances on every change of the excerpt, by any writer, and is never rewound, so an excerpt changed and
-- later restored is still a different revision: a personal Assistant delivery of the excerpt as the item's Reader body
-- (`reader.documents.get`) is pinned to it, and any change since stops a continued context.
CREATE FUNCTION public.rainver_source_item_excerpt_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.excerpt_revision := OLD.excerpt_revision + 1;
  RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER source_items_excerpt_revision BEFORE UPDATE ON public.source_items FOR EACH ROW
  WHEN (OLD.excerpt IS DISTINCT FROM NEW.excerpt OR OLD.excerpt_revision IS DISTINCT FROM NEW.excerpt_revision)
  EXECUTE FUNCTION public.rainver_source_item_excerpt_revision();


RESET search_path;

CREATE TABLE "room_message_text_origins" (
	"message_id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"session_id" varchar(36) NOT NULL,
	"author_user_id" varchar(36) NOT NULL,
	"origin" varchar(16) NOT NULL,
	"content_sha256" varchar(64) NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "ck_room_message_text_origins_origin" CHECK (origin IN ('typed', 'appended')),
	CONSTRAINT "ck_room_message_text_origins_sha256" CHECK (content_sha256 ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "room_message_text_origins" ADD CONSTRAINT "room_message_text_origins_message_id_fkey" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_message_text_origins" ADD CONSTRAINT "room_message_text_origins_session_scope_fkey" FOREIGN KEY ("session_id","space_id") REFERENCES "public"."sessions"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_message_text_origins" ADD CONSTRAINT "room_message_text_origins_author_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_room_message_text_origins_session" ON "room_message_text_origins" USING btree ("space_id","session_id");

RESET search_path;

ALTER TABLE "reader_comment_threads" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "reader_comments" ADD COLUMN "access_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- A Reader discussion thread and comment have a generation, like the annotation they are on (migration 0049, whose
-- function this reuses), by any writer. A thread or comment given to the personal Assistant's model
-- (`reader.annotations.threads`) is continued only while it is still at the generation it was given under, so an
-- archive undone before the next check, or a comment's text rewritten (archived or not), stops the continuation.
-- A thread advances when it is archived or restored, or moved; a resolve or reopen, and a comment added, leave it.
CREATE TRIGGER reader_comment_threads_access_revision BEFORE UPDATE ON public.reader_comment_threads FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.annotation_id, OLD.status = 'archived')
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.annotation_id, NEW.status = 'archived'))
  EXECUTE FUNCTION public.rainver_run_access_revision();--> statement-breakpoint
-- A comment advances on any change of its text, status, thread or Space.
CREATE TRIGGER reader_comments_access_revision BEFORE UPDATE ON public.reader_comments FOR EACH ROW
  WHEN (ROW(OLD.space_id, OLD.thread_id, OLD.body, OLD.status)
        IS DISTINCT FROM
        ROW(NEW.space_id, NEW.thread_id, NEW.body, NEW.status))
  EXECUTE FUNCTION public.rainver_run_access_revision();


RESET search_path;

-- Application digest proposals depend on the current Gmail connection generation
-- and Agent read permission. Invalidate the affected Attention projection in the
-- same transaction, while leaving connection telemetry outside the revision.
CREATE TRIGGER attention_source_insert AFTER INSERT ON public.gmail_connections
  REFERENCING NEW TABLE AS attention_changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_delete AFTER DELETE ON public.gmail_connections
  REFERENCING OLD TABLE AS attention_changed_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_update
  AFTER UPDATE OF id, space_id, status, agent_read_enabled, generation ON public.gmail_connections
  FOR EACH ROW
  WHEN (ROW(OLD.id, OLD.space_id, OLD.status, OLD.agent_read_enabled, OLD.generation)
        IS DISTINCT FROM
        ROW(NEW.id, NEW.space_id, NEW.status, NEW.agent_read_enabled, NEW.generation))
  EXECUTE FUNCTION public.rainver_attention_source_changed();
--> statement-breakpoint
CREATE TRIGGER attention_source_truncate AFTER TRUNCATE ON public.gmail_connections
  FOR EACH STATEMENT EXECUTE FUNCTION public.rainver_attention_source_changed();


RESET search_path;

ALTER TABLE "gmail_digest_mail_items" ADD COLUMN "backfill_sent" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "gmail_read_audit_events" ADD COLUMN "backfill_selection" jsonb;

RESET search_path;

ALTER TABLE "project_brief_versions" ADD COLUMN "summary_citation_bindings_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "project_brief_versions" ADD CONSTRAINT "ck_project_brief_versions_summary_bindings_array" CHECK (jsonb_typeof(summary_citation_bindings_json) = 'array');

RESET search_path;

ALTER TABLE "project_brief_versions" ADD COLUMN "expected_active_brief_version_id" varchar(36);

RESET search_path;
