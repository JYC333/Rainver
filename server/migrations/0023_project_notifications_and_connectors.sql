-- rainver:maintenance
-- rainver:maintenance
-- Preserve historical versions, deployment references and Agent snapshots.
WITH retired AS (
  UPDATE "evolvable_assets"
  SET "status" = 'archived', "updated_at" = now()
  WHERE "asset_type" = 'prompt_template' AND "asset_key" IN (
    'agent.default_assistant.system', 'agent_role.activity_reflector.system',
    'agent_role.coding_reviewer.system', 'agent_role.knowledge_curator.system',
    'agent_role.memory_reflector.system', 'agent_role.personal_assistant.system',
    'agent_role.research_reader.system'
  )
  RETURNING "id"
), archived_deployments AS (
  UPDATE "prompt_deployment_refs"
  SET "status" = 'archived', "updated_at" = now()
  WHERE "status" = 'active' AND "asset_id" IN (SELECT "id" FROM retired)
)
UPDATE "evolvable_asset_pins"
SET "status" = 'archived'
WHERE "status" = 'active' AND "asset_id" IN (SELECT "id" FROM retired);
--> statement-breakpoint
UPDATE "agent_versions"
SET "follows_seed_key" = 'personal_assistant'
WHERE "follows_seed_key" = 'agent_role.personal_assistant.system';


RESET search_path;

CREATE TABLE "system_data_pack_releases" (
	"pack_id" varchar(64) NOT NULL,
	"content_version" varchar(64) NOT NULL,
	"content_sha256" varchar(64) NOT NULL,
	"content" text NOT NULL,
	"title" text NOT NULL,
	"consumers" jsonb NOT NULL,
	CONSTRAINT "system_data_pack_releases_pack_id_content_version_pk" PRIMARY KEY("pack_id","content_version"),
	CONSTRAINT "ck_system_data_pack_consumers" CHECK (jsonb_typeof("system_data_pack_releases"."consumers") = 'array')
);


RESET search_path;

CREATE TABLE "notification_connector_challenges" (
	"user_id" varchar(36) PRIMARY KEY NOT NULL,
	"id" varchar(36) NOT NULL,
	"secret_ref" text,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "personal_notification_connectors" (
	"user_id" varchar(36) NOT NULL,
	"channel" varchar(32) NOT NULL,
	"generation" varchar(36) NOT NULL,
	"secret_ref" text NOT NULL,
	"ready" boolean DEFAULT false NOT NULL,
	CONSTRAINT "personal_notification_connectors_user_id_channel_pk" PRIMARY KEY("user_id","channel"),
	CONSTRAINT "ck_personal_notification_connector_channel" CHECK ("personal_notification_connectors"."channel" = 'wechat')
);
--> statement-breakpoint
CREATE TABLE "project_notification_deliveries" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"project_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"channel" varchar(32) NOT NULL,
	"event_key" varchar(255) NOT NULL,
	"connector_generation" varchar(36) NOT NULL,
	"status" varchar(32) DEFAULT 'queued' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_project_notification_delivery_event" UNIQUE("project_id","user_id","channel","event_key"),
	CONSTRAINT "ck_project_notification_delivery_channel" CHECK ("project_notification_deliveries"."channel" = 'wechat'),
	CONSTRAINT "ck_project_notification_delivery_status" CHECK ("project_notification_deliveries"."status" in ('queued', 'attempted', 'accepted', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "project_notification_preferences" (
	"project_id" varchar(36) NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"wechat_enabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "project_notification_preferences_project_id_user_id_pk" PRIMARY KEY("project_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "notification_connector_challenges" ADD CONSTRAINT "notification_connector_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD CONSTRAINT "personal_notification_connectors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_deliveries" ADD CONSTRAINT "project_notification_deliveries_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_deliveries" ADD CONSTRAINT "project_notification_deliveries_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_preferences" ADD CONSTRAINT "project_notification_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_notification_preferences" ADD CONSTRAINT "project_notification_preferences_project_fkey" FOREIGN KEY ("project_id","space_id") REFERENCES "public"."projects"("id","space_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_notification_connector_challenges_expiry" ON "notification_connector_challenges" USING btree ("expires_at");

RESET search_path;

CREATE TABLE "calendar_events" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"space_id" varchar(36) NOT NULL,
	"created_by_user_id" varchar(36),
	"title" varchar(256) NOT NULL,
	"description" text,
	"start_date" date,
	"end_date" date,
	"starts_at" timestamp (3) with time zone,
	"ends_at" timestamp (3) with time zone,
	"time_zone" varchar(100),
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ck_calendar_events_schedule" CHECK (
    (start_date IS NOT NULL AND end_date IS NOT NULL AND start_date < end_date
     AND starts_at IS NULL AND ends_at IS NULL AND time_zone IS NULL)
    OR
    (start_date IS NULL AND end_date IS NULL
     AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND starts_at < ends_at AND time_zone IS NOT NULL)
  )
);
--> statement-breakpoint
ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "calendar_events" ADD CONSTRAINT "calendar_events_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_calendar_events_date" ON "calendar_events" USING btree ("space_id","start_date") WHERE start_date IS NOT NULL;--> statement-breakpoint
CREATE INDEX "ix_calendar_events_time" ON "calendar_events" USING btree ("space_id","starts_at") WHERE starts_at IS NOT NULL;

RESET search_path;

CREATE TABLE "wechat_room_inputs" (
	"id" varchar(36) PRIMARY KEY NOT NULL,
	"user_id" varchar(36) NOT NULL,
	"generation" varchar(36) NOT NULL,
	"vendor_message_id" varchar(32) NOT NULL,
	"route_revision" varchar(36) NOT NULL,
	"queued_message_id" varchar(36),
	"reply_context_ref" text,
	"next_check_at" timestamp with time zone DEFAULT now() NOT NULL,
	"status" varchar(16) DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_wechat_room_input" UNIQUE("user_id","generation","vendor_message_id"),
	CONSTRAINT "ck_wechat_room_input_status" CHECK ("wechat_room_inputs"."status" in ('pending', 'attempted', 'accepted', 'failed', 'skipped'))
);
--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD COLUMN "room_session_id" varchar(36);--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD COLUMN "room_route_revision" varchar(36);--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD COLUMN "room_polled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "wechat_room_inputs" ADD CONSTRAINT "wechat_room_inputs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wechat_room_inputs" ADD CONSTRAINT "wechat_room_inputs_queued_message_id_room_queued_messages_id_fk" FOREIGN KEY ("queued_message_id") REFERENCES "public"."room_queued_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_wechat_room_inputs_pending" ON "wechat_room_inputs" USING btree ("next_check_at","created_at","id") WHERE "wechat_room_inputs"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD CONSTRAINT "personal_notification_connectors_room_session_id_sessions_id_fk" FOREIGN KEY ("room_session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;

RESET search_path;

ALTER TABLE "personal_notification_connectors" ADD COLUMN "room_reply_model" jsonb DEFAULT '{"mode":"automatic"}'::jsonb NOT NULL;

RESET search_path;

ALTER TABLE "personal_notification_connectors" RENAME COLUMN "room_reply_model" TO "home_reply_model";--> statement-breakpoint
ALTER TABLE "personal_notification_connectors" ADD COLUMN "room_choices" jsonb;--> statement-breakpoint
ALTER TABLE "wechat_room_inputs" ADD COLUMN "inbound_text_ref" text;--> statement-breakpoint
ALTER TABLE "wechat_room_inputs" ADD COLUMN "system_reply" text;--> statement-breakpoint
ALTER TABLE "wechat_room_inputs" ADD COLUMN "personal_run_id" varchar(36);
--> statement-breakpoint
-- Previous Room-scoped selections never authorize spending on a personal chat.
UPDATE personal_notification_connectors
   SET room_session_id=NULL, room_route_revision=NULL, room_polled_at=NULL, home_reply_model=DEFAULT
 WHERE channel='wechat';
--> statement-breakpoint
WITH retired AS (
  UPDATE wechat_room_inputs SET status='skipped', reply_context_ref=NULL
   WHERE status='pending' RETURNING queued_message_id
)
UPDATE room_queued_messages queued SET status='withdrawn', updated_at=now()
  FROM retired WHERE queued.id=retired.queued_message_id AND queued.status='queued';


RESET search_path;

ALTER TABLE "wechat_room_inputs" ADD COLUMN "lookup_pointers" jsonb;

RESET search_path;

ALTER TABLE "content_egress_records" ALTER COLUMN "target_artifact_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "content_egress_records" ALTER COLUMN "disclosure_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD COLUMN "target_wechat_receipt_id" varchar(36);--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "content_egress_records_wechat_receipt_fkey" FOREIGN KEY ("target_wechat_receipt_id") REFERENCES "public"."wechat_room_inputs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "uq_content_egress_records_wechat_space" UNIQUE("target_wechat_receipt_id","source_space_id");--> statement-breakpoint
ALTER TABLE "content_egress_records" ADD CONSTRAINT "ck_content_egress_records_target" CHECK ((
    ("content_egress_records"."target_artifact_id" IS NOT NULL AND "content_egress_records"."disclosure_id" IS NOT NULL AND "content_egress_records"."target_wechat_receipt_id" IS NULL)
    OR ("content_egress_records"."target_artifact_id" IS NULL AND "content_egress_records"."disclosure_id" IS NULL AND "content_egress_records"."target_wechat_receipt_id" IS NOT NULL)
  ));

RESET search_path;

ALTER TABLE "gmail_digests" ADD COLUMN "mail_recovery_after" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "gmail_digests" ADD COLUMN "mail_recovery_partial" boolean DEFAULT false NOT NULL;

RESET search_path;

DROP INDEX "ix_source_items_source_external_id";--> statement-breakpoint
ALTER TABLE "source_items" ALTER COLUMN "source_external_id" SET DATA TYPE text;--> statement-breakpoint
CREATE INDEX "ix_source_items_source_external_id" ON "source_items" USING hash ("source_external_id");

RESET search_path;
