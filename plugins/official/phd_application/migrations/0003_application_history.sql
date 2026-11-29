CREATE TABLE "plugin_phd_application"."application_history" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"application_id" text NOT NULL,
	"project_shared" boolean NOT NULL,
	"private_to" text,
	"actor_kind" text NOT NULL,
	"actor_id" text NOT NULL,
	"source" text NOT NULL,
	"operation" text NOT NULL,
	"changes" jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
	CONSTRAINT "application_history_space_id_project_id_id_pk" PRIMARY KEY("space_id","project_id","id")
);
--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_history" ADD CONSTRAINT "application_history_application_fk" FOREIGN KEY ("space_id","user_id","project_id","application_id") REFERENCES "plugin_phd_application"."applications"("space_id","user_id","project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "application_history_recent_idx" ON "plugin_phd_application"."application_history" USING btree ("space_id","project_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "application_history_record_idx" ON "plugin_phd_application"."application_history" USING btree ("space_id","project_id","application_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);