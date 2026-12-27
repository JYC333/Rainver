ALTER TABLE "plugin_phd_application"."application_mail_facts" DROP CONSTRAINT "application_mail_facts_source_key";--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_mail_facts" ADD COLUMN "source_mailbox_id" text;--> statement-breakpoint
UPDATE "plugin_phd_application"."application_mail_facts" SET "source_mailbox_id"='legacy:' || "user_id" WHERE "source_mailbox_id" IS NULL;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_mail_facts" ALTER COLUMN "source_mailbox_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_mail_facts" ADD CONSTRAINT "application_mail_facts_source_key" UNIQUE("space_id","project_id","source_mailbox_id","source_message_id","effect_key","application_id");
