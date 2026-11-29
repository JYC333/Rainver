CREATE TABLE "plugin_phd_application"."opportunities" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"identity" text NOT NULL,
	"project_shared" boolean DEFAULT true NOT NULL,
	"evidence" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunities_space_id_project_id_id_pk" PRIMARY KEY("space_id","project_id","id"),
	CONSTRAINT "opportunities_round_key" UNIQUE("space_id","project_id","identity"),
	CONSTRAINT "opportunities_shared" CHECK ("plugin_phd_application"."opportunities"."project_shared")
);
--> statement-breakpoint
CREATE TABLE "plugin_phd_application"."opportunity_searches" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"project_shared" boolean DEFAULT true NOT NULL,
	"evidence" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "opportunity_searches_space_id_project_id_id_pk" PRIMARY KEY("space_id","project_id","id"),
	CONSTRAINT "opportunity_searches_shared" CHECK ("plugin_phd_application"."opportunity_searches"."project_shared")
);
--> statement-breakpoint
CREATE INDEX "opportunity_searches_recent" ON "plugin_phd_application"."opportunity_searches" USING btree ("space_id","project_id","created_at");