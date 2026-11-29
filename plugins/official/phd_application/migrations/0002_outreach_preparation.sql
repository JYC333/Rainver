ALTER TABLE "plugin_phd_application"."applications" ADD COLUMN "opportunity_id" text;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD COLUMN "opportunity_snapshot" jsonb;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD COLUMN "outreach_task_id" text;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD CONSTRAINT "applications_opportunity_fk" FOREIGN KEY ("space_id","project_id","opportunity_id") REFERENCES "plugin_phd_application"."opportunities"("space_id","project_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD CONSTRAINT "applications_opportunity_key" UNIQUE("space_id","project_id","opportunity_id");--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD CONSTRAINT "applications_outreach_link" CHECK ((
    "plugin_phd_application"."applications"."opportunity_id" IS NULL AND "plugin_phd_application"."applications"."opportunity_snapshot" IS NULL AND "plugin_phd_application"."applications"."outreach_task_id" IS NULL
  ) OR (
    "plugin_phd_application"."applications"."opportunity_id" IS NOT NULL AND "plugin_phd_application"."applications"."opportunity_snapshot" IS NOT NULL AND "plugin_phd_application"."applications"."outreach_task_id" IS NOT NULL
    AND "plugin_phd_application"."applications"."project_shared" AND "plugin_phd_application"."applications"."track" = 'phd'
  ));