ALTER TABLE "plugin_phd_application"."applications" ADD COLUMN "history_previous_values_private" boolean DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE "plugin_phd_application"."applications" AS a
SET "history_previous_values_private" = true
WHERE EXISTS (
  SELECT 1 FROM "plugin_phd_application"."application_mail_facts" AS f
  WHERE f.space_id = a.space_id AND f.project_id = a.project_id AND f.application_id = a.id
    AND f.outcome = 'recorded'
);
