-- rainver:plugin-squash [["0006_application_items",6188],["0007_application_item_schedule",1950],["0008_application_item_recovery",6414],["0009_application_fact_timing",3253],["0010_application_follow_up",778],["0011_personal_follow_up",271]]
CREATE TABLE "plugin_phd_application"."application_items" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"id" text NOT NULL,
	"application_id" text NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"due_on" date,
	"state" text DEFAULT 'action' NOT NULL,
	"identity_key" text,
	"evidence" text,
	"source_kind" text DEFAULT 'manual' NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"material_id" text,
	"duplicate_of" text,
	"prior_task_id" text,
	"review_reason" text,
	"task_id" text,
	"date_changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"attended" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "application_items_space_id_user_id_project_id_id_pk" PRIMARY KEY("space_id","user_id","project_id","id"),
	CONSTRAINT "application_items_state_check" CHECK ("plugin_phd_application"."application_items"."state" IN ('action','waiting','event','done','cancelled','review'))
);
--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD CONSTRAINT "application_items_application_fk" FOREIGN KEY ("space_id","user_id","project_id","application_id") REFERENCES "plugin_phd_application"."applications"("space_id","user_id","project_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "application_items_application_idx" ON "plugin_phd_application"."application_items" USING btree ("space_id","user_id","project_id","application_id");--> statement-breakpoint
INSERT INTO plugin_phd_application.application_items
  (space_id,user_id,project_id,id,application_id,kind,label,due_on,state,identity_key,source_kind,duplicate_of,
   prior_task_id,review_reason,task_id,date_changed_at,attended,created_at,updated_at)
WITH ranked AS (
  SELECT d.*, a.track,
    CASE WHEN d.kind='decision' AND a.status IN ('offer','accepted','declined') THEN 'offer_reply' ELSE d.kind END AS item_kind,
    row_number() OVER exact AS exact_rank, first_value(d.id) OVER exact AS first_id,
    row_number() OVER task AS task_rank
  FROM plugin_phd_application.application_deadlines d
  JOIN plugin_phd_application.applications a USING (space_id,user_id,project_id)
  WHERE a.id=d.application_id
  WINDOW exact AS (PARTITION BY d.space_id,d.project_id,d.application_id,d.kind,d.due_on,d.label,d.task_id,d.attended
    ORDER BY d.created_at,d.id),
    task AS (PARTITION BY d.space_id,d.project_id,d.task_id ORDER BY d.created_at,d.id)
), counted AS (
  SELECT ranked.*,count(*) FILTER(WHERE exact_rank=1) OVER (PARTITION BY space_id,project_id,application_id,kind) AS kind_count
  FROM ranked
)
SELECT space_id,user_id,project_id,id,application_id,item_kind,label,due_on,
  CASE WHEN exact_rank>1 THEN 'cancelled'
       WHEN (task_id IS NOT NULL AND task_rank>1) OR (kind_count>1 AND kind IN ('application','funding','decision')) THEN 'review'
       WHEN attended THEN 'done'
       WHEN kind IN ('meeting','interview') THEN 'event'
       WHEN kind='decision' AND item_kind='decision' OR kind='references' AND task_id IS NULL THEN 'waiting'
       ELSE 'action' END,
  CASE WHEN exact_rank=1 AND kind_count=1 AND kind=CASE WHEN track='funding' THEN 'funding' ELSE 'application' END THEN 'submission'
       WHEN exact_rank=1 AND kind_count=1 AND item_kind='offer_reply' THEN 'offer_reply' END,
  'migration',CASE WHEN exact_rank>1 THEN first_id END,
  CASE WHEN task_rank>1 THEN task_id END,
  CASE WHEN exact_rank>1 THEN NULL WHEN task_id IS NOT NULL AND task_rank>1 THEN 'shared_legacy_task'
       WHEN kind_count>1 AND kind IN ('application','funding','decision') THEN 'ambiguous_legacy_dates' END,
  CASE WHEN task_rank=1 THEN task_id END,date_changed_at,attended,created_at,updated_at
FROM counted;
--> statement-breakpoint
INSERT INTO plugin_phd_application.application_items
  (space_id,user_id,project_id,id,application_id,kind,state,identity_key,source_kind,date_changed_at,created_at,updated_at)
SELECT a.space_id,a.user_id,a.project_id,a.id,a.id,
  CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END,
  CASE WHEN a.submission='automatic' THEN 'waiting' ELSE 'action' END,'submission','migration',a.created_at,a.created_at,a.updated_at
FROM plugin_phd_application.applications a
WHERE NOT EXISTS (SELECT 1 FROM plugin_phd_application.application_items i
  WHERE i.space_id=a.space_id AND i.project_id=a.project_id AND i.application_id=a.id AND i.kind=CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END);
--> statement-breakpoint
INSERT INTO plugin_phd_application.application_items
  (space_id,user_id,project_id,id,application_id,kind,state,identity_key,source_kind,created_at,updated_at)
SELECT a.space_id,a.user_id,a.project_id,'offer:'||a.id,a.id,'offer_reply','action','offer_reply','migration',a.created_at,a.updated_at
FROM plugin_phd_application.applications a
WHERE a.status='offer' AND NOT EXISTS (SELECT 1 FROM plugin_phd_application.application_items i
  WHERE i.space_id=a.space_id AND i.project_id=a.project_id AND i.application_id=a.id AND i.kind='offer_reply');
--> statement-breakpoint
INSERT INTO plugin_phd_application.application_items
  (space_id,user_id,project_id,id,application_id,kind,state,identity_key,source_kind,task_id,created_at,updated_at)
SELECT a.space_id,a.user_id,a.project_id,'outreach:'||a.id,a.id,'supervisor_contact','action','outreach','migration',
  a.outreach_task_id,a.created_at,a.updated_at
FROM plugin_phd_application.applications a WHERE a.outreach_task_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM plugin_phd_application.application_items i
    WHERE i.space_id=a.space_id AND i.project_id=a.project_id AND i.task_id=a.outreach_task_id);
--> statement-breakpoint
DROP TABLE "plugin_phd_application"."application_deadlines";
--> statement-breakpoint
CREATE UNIQUE INDEX "application_items_identity_key" ON "plugin_phd_application"."application_items" USING btree ("space_id","project_id","application_id","identity_key");--> statement-breakpoint
CREATE UNIQUE INDEX "application_items_task_key" ON "plugin_phd_application"."application_items" USING btree ("space_id","project_id","task_id");

CREATE VIEW "plugin_phd_application"."application_item_schedule" AS (
  SELECT i.space_id,i.project_id,i.user_id,i.application_id,i.id,
    CASE
      WHEN i.state IN ('done','cancelled','review') THEN i.state
      WHEN i.kind=CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END AND a.submission IS DISTINCT FROM 'automatic'
        AND (a.submission_recorded_at IS NOT NULL OR a.status IN ('submitted','under_review','waitlisted','interview','offer','accepted'))
        THEN 'done'
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') THEN 'done'
      WHEN a.archived_at IS NOT NULL OR a.status IN ('accepted','declined','withdrawn','rejected') THEN 'cancelled'
      WHEN i.kind='offer_reply' AND a.status<>'offer' THEN 'waiting'
      WHEN i.kind='funding' AND a.submission='automatic' THEN 'waiting'
      WHEN i.identity_key='submission' AND o.evidence #>> '{verification,status,state}'='closed' THEN 'cancelled'
      ELSE i.state
    END AS effective_state,
    verified.at AS official_at,
    CASE WHEN verified.at IS NOT NULL THEN o.evidence #>> '{verification,deadline,evidence,url}' END AS official_source
  FROM plugin_phd_application.application_items i
  JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
  LEFT JOIN plugin_phd_application.opportunities o ON (o.space_id,o.project_id,o.id)=(a.space_id,a.project_id,a.opportunity_id) AND o.project_shared
  LEFT JOIN LATERAL (
    SELECT CASE WHEN i.identity_key='submission' AND i.due_on IS NULL AND i.date_changed_at=i.created_at
      AND o.evidence->>'fit'<>'ineligible' AND o.evidence #>> '{verification,status,state}'='open'
      AND o.evidence #>> '{verification,deadline,kind}'='fixed'
      AND o.evidence #> '{verification,conflicts}'='[]'::jsonb
      THEN (o.evidence #>> '{verification,deadline,at}')::timestamptz END AS at
  ) verified ON true
);
DROP VIEW "plugin_phd_application"."application_item_schedule";--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD COLUMN "official_task_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD COLUMN "settled_task_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD COLUMN "auto_cancelled_at" timestamp with time zone;--> statement-breakpoint
CREATE VIEW "plugin_phd_application"."application_item_schedule" AS (
  SELECT i.space_id,i.project_id,i.user_id,i.application_id,i.id,
    CASE
      WHEN a.archived_at IS NOT NULL THEN 'cancelled'
      WHEN i.state IN ('done','cancelled','review') THEN i.state
      WHEN i.attended THEN 'done'
      WHEN facts.submitted THEN 'done'
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') THEN 'done'
      WHEN a.status IN ('declined','withdrawn','rejected') THEN 'cancelled'
      WHEN i.kind='offer_reply' AND a.status<>'offer' THEN 'waiting'
      WHEN i.kind='funding' AND a.submission='automatic' THEN 'waiting'
      WHEN i.identity_key='submission' AND o.evidence #>> '{verification,status,state}'='closed' THEN 'cancelled'
      ELSE i.state
    END AS effective_state,
    verified.at AS official_at,
    CASE WHEN verified.at IS NOT NULL THEN o.evidence #>> '{verification,deadline,evidence,url}' END AS official_source,
    CASE WHEN verified.at IS NOT NULL THEN left(o.evidence #>> '{verification,deadline,at}',10) END AS official_day,
    CASE WHEN facts.submitted THEN coalesce(a.submission_recorded_at,a.status_changed_at)
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') OR a.status IN ('declined','withdrawn','rejected')
      THEN a.status_changed_at END AS settlement_at
  FROM plugin_phd_application.application_items i
  JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
  LEFT JOIN plugin_phd_application.opportunities o ON (o.space_id,o.project_id,o.id)=(a.space_id,a.project_id,a.opportunity_id) AND o.project_shared
  CROSS JOIN LATERAL (
    SELECT i.kind=CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END AND a.submission IS DISTINCT FROM 'automatic'
      AND (a.submission_recorded_at IS NOT NULL OR a.status IN ('submitted','under_review','waitlisted','interview','offer','accepted')) AS submitted
  ) facts
  LEFT JOIN LATERAL (
    SELECT CASE WHEN i.identity_key='submission' AND i.due_on IS NULL AND i.date_changed_at=i.created_at
      AND o.evidence->>'fit'<>'ineligible' AND o.evidence #>> '{verification,status,state}'='open'
      AND o.evidence #>> '{verification,deadline,kind}'='fixed'
      AND o.evidence #> '{verification,conflicts}'='[]'::jsonb
      THEN (o.evidence #>> '{verification,deadline,at}')::timestamptz END AS at
  ) verified ON true
);
--> statement-breakpoint
-- 0006 preserved all rows. Reclassify only migrated ambiguity, keeping the
-- Task-bearing representative when its date and label agree with an unlinked row.
UPDATE plugin_phd_application.application_items i
SET state='cancelled',duplicate_of=r.representative,review_reason=NULL
FROM (
  SELECT i.space_id,i.project_id,i.user_id,i.id,
    first_value(id) OVER same_date AS representative,
    count(task_id) OVER (same_date ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS tasks
  FROM plugin_phd_application.application_items i
  WHERE i.source_kind='migration' AND i.duplicate_of IS NULL
    AND i.review_reason='ambiguous_legacy_dates'
  WINDOW same_date AS (PARTITION BY space_id,project_id,user_id,application_id,kind,due_on,label
    ORDER BY (task_id IS NOT NULL) DESC,created_at,id)
) r
WHERE (i.space_id,i.project_id,i.user_id,i.id)=(r.space_id,r.project_id,r.user_id,r.id)
  AND r.tasks<=1 AND r.id<>r.representative;
--> statement-breakpoint
UPDATE plugin_phd_application.application_items i
SET state=CASE WHEN i.kind='decision' THEN 'waiting' ELSE 'action' END,review_reason=NULL,
    identity_key=CASE WHEN i.kind=CASE WHEN c.track='funding' THEN 'funding' ELSE 'application' END THEN 'submission'
                      WHEN i.kind='offer_reply' THEN 'offer_reply' ELSE i.identity_key END
FROM (
  SELECT i.space_id,i.project_id,i.user_id,i.id,i.kind,a.track,
    count(*) OVER (PARTITION BY i.space_id,i.project_id,i.user_id,i.application_id,i.kind,
      CASE WHEN i.kind='funding' AND a.track='phd' THEN lower(regexp_replace(trim(i.label), '\s+', ' ', 'g')) END) AS candidates
  FROM plugin_phd_application.application_items i
  JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
  WHERE i.state<>'cancelled' AND i.duplicate_of IS NULL
) c
WHERE (i.space_id,i.project_id,i.user_id,i.id)=(c.space_id,c.project_id,c.user_id,c.id)
  AND c.candidates=1 AND i.review_reason='ambiguous_legacy_dates';
--> statement-breakpoint
-- Older edits could leave a name or meeting day under its former key.
-- Clear those keys before rebuilding, so reordered keys never collide.
UPDATE plugin_phd_application.application_items
SET identity_key=NULL
WHERE left(identity_key,1)='[';
--> statement-breakpoint
UPDATE plugin_phd_application.application_items i
SET identity_key=c.current_key
FROM (
  SELECT k.*,count(*) OVER (PARTITION BY space_id,project_id,application_id,current_key) AS matches
  FROM (
    SELECT i.space_id,i.project_id,i.user_id,i.application_id,i.id,
      concat('[',to_json(i.kind),',',coalesce(to_json(i.material_id)::text,'null'),',',
        to_json(lower(regexp_replace(btrim(coalesce(i.label,'')), '[[:space:]]+', ' ', 'g'))),',',
        coalesce(to_json(CASE WHEN i.kind IN ('meeting','interview') THEN i.due_on END)::text,'null'),']') AS current_key
    FROM plugin_phd_application.application_items i
    JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
    WHERE i.identity_key IS NULL AND i.duplicate_of IS NULL AND i.state<>'review' AND i.review_reason IS DISTINCT FROM 'dismissed_legacy_date'
      AND i.kind NOT IN ('offer_reply',CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END)
  ) k
) c
WHERE (i.space_id,i.project_id,i.user_id,i.id)=(c.space_id,c.project_id,c.user_id,c.id)
  AND c.matches=1;

DROP VIEW "plugin_phd_application"."application_item_schedule";--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."applications" ADD COLUMN "submission_inferred_at" timestamp with time zone;--> statement-breakpoint
CREATE VIEW "plugin_phd_application"."application_item_schedule" AS (
  SELECT i.space_id,i.project_id,i.user_id,i.application_id,i.id,
    CASE
      WHEN a.archived_at IS NOT NULL THEN 'cancelled'
      WHEN i.state IN ('done','cancelled','review') THEN i.state
      WHEN i.attended THEN 'done'
      WHEN facts.submitted THEN 'done'
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') THEN 'done'
      WHEN a.status IN ('declined','withdrawn','rejected') THEN 'cancelled'
      WHEN i.kind='offer_reply' AND a.status<>'offer' THEN 'waiting'
      WHEN i.kind='funding' AND a.submission='automatic' THEN 'waiting'
      WHEN i.identity_key='submission' AND o.evidence #>> '{verification,status,state}'='closed' THEN 'cancelled'
      ELSE i.state
    END AS effective_state,
    verified.at AS official_at,
    CASE WHEN verified.at IS NOT NULL THEN o.evidence #>> '{verification,deadline,evidence,url}' END AS official_source,
    CASE WHEN verified.at IS NOT NULL THEN left(o.evidence #>> '{verification,deadline,at}',10) END AS official_day,
    CASE WHEN facts.submitted THEN coalesce(a.submission_recorded_at,a.submission_inferred_at,a.created_at)
      WHEN i.kind='offer_reply' AND a.status IN ('accepted','declined') OR a.status IN ('declined','withdrawn','rejected')
      THEN a.status_changed_at END AS settlement_at,
    candidate.at AS available_official_at,
    (a.archived_at IS NULL AND a.status NOT IN ('declined','withdrawn','rejected')
      AND (i.kind<>CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END OR
        (NOT facts.submitted AND a.submission IS DISTINCT FROM 'automatic'
         AND (o.evidence #>> '{verification,status,state}') IS DISTINCT FROM 'closed'))
      AND (i.kind<>'offer_reply' OR a.status='offer')) AS can_reopen
  FROM plugin_phd_application.application_items i
  JOIN plugin_phd_application.applications a ON (a.space_id,a.project_id,a.user_id,a.id)=(i.space_id,i.project_id,i.user_id,i.application_id)
  LEFT JOIN plugin_phd_application.opportunities o ON (o.space_id,o.project_id,o.id)=(a.space_id,a.project_id,a.opportunity_id) AND o.project_shared
  CROSS JOIN LATERAL (
    SELECT i.kind=CASE WHEN a.track='funding' THEN 'funding' ELSE 'application' END AND a.submission IS DISTINCT FROM 'automatic'
      AND (a.submission_recorded_at IS NOT NULL OR a.status IN ('submitted','under_review','waitlisted','interview','offer','accepted')) AS submitted
  ) facts
  LEFT JOIN LATERAL (
    SELECT CASE WHEN i.identity_key='submission'
      AND o.evidence->>'fit'<>'ineligible' AND o.evidence #>> '{verification,status,state}'='open'
      AND o.evidence #>> '{verification,deadline,kind}'='fixed'
      AND o.evidence #> '{verification,conflicts}'='[]'::jsonb
      THEN (o.evidence #>> '{verification,deadline,at}')::timestamptz END AS at
  ) candidate ON true
  CROSS JOIN LATERAL (
    SELECT CASE WHEN i.due_on IS NULL AND (i.date_changed_at=i.created_at OR i.source_kind='official')
      THEN candidate.at END AS at
  ) verified
);
CREATE TABLE "plugin_phd_application"."reminder_preferences" (
	"space_id" text NOT NULL,
	"user_id" text NOT NULL,
	"project_id" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"zone" text DEFAULT 'UTC' NOT NULL,
	"snooze_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reminder_preferences_space_id_user_id_project_id_pk" PRIMARY KEY("space_id","user_id","project_id")
);
--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD COLUMN "mail_progress_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."application_items" ADD COLUMN "mail_task_at" timestamp with time zone;
ALTER TABLE "plugin_phd_application"."reminder_preferences" ADD COLUMN "item_snoozes" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "plugin_phd_application"."reminder_preferences" ADD COLUMN "pending_official" jsonb DEFAULT '{}'::jsonb NOT NULL;