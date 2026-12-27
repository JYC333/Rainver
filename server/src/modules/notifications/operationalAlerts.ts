import { contentResourceDefinition } from "../access/contentAccessRegistry.js";
import { contentAccessLevelSql, contentReadSql } from "../access/contentAccessSql.js";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../config.js";
import { getDbPool } from "../../db/pool.js";
import type { Queryable } from "../routeUtils/common.js";
import { redactEvidenceText, sanitizeEvidenceJson } from "../runs/evidenceRedaction.js";

export interface OperationalAlertInput {
  kind: "browser_schedule" | "following_source_failed" | "information_supply_stopped" | "workspace_integration_completed" | "job_exhausted" | "automation_fire_failed" | "scheduler_task_failed" | "file_storage" | "autonomous_review_timeout" | "source_annotation_recovery" | "project_daily_digest" | "briefing_changes" | "following_updates" | "gmail_monitor_matches" | "gmail_monitoring_health" | "phd_opportunity_update" | "phd_application_reminder" | "information_alert" | "work_failure";
  title: string;
  message: string;
  dedupeKey: string;
  spaceId: string;
  userId?: string | null;
  projectId?: string | null;
  sourceRunId?: string | null;
  sourceTaskId?: string | null;
  payload?: Record<string, unknown>;
  /**
   * When an existing alert under this key comes back to the Inbox. `always`
   * (the default) makes every emit unread again. `changed` does so only when
   * what it says changed, so a periodic sync re-asserting the same state
   * leaves a notice the person already read or dismissed alone. A payload's
   * `attribution` records what the alert was written from, not what it says
   * (`recoveryAttribution`): a change of it alone is stored without bringing
   * the notice back.
   */
  resurface?: "always" | "changed";
}

export interface OperationalAlertPort {
  emit(input: OperationalAlertInput): Promise<void>;
}

const aggregateKeyPrefix = "operational_alert:";

/** Match the existing 128-character storage format, including already-truncated keys. */
export function storedAlertDedupeKey(dedupeKey: string): string {
  return dedupeKey.slice(0, 128 - aggregateKeyPrefix.length);
}

function aggregateKey(dedupeKey: string): string {
  return aggregateKeyPrefix + storedAlertDedupeKey(dedupeKey);
}

export class OperationalAlertService implements OperationalAlertPort {
  constructor(private readonly db: Queryable) {}

  static fromConfig(config: ServerConfig): OperationalAlertService | null {
    return config.databaseUrl ? new OperationalAlertService(getDbPool(config.databaseUrl)) : null;
  }

  async emit(input: OperationalAlertInput): Promise<void> {
    const now = new Date().toISOString();
    const payload = sanitizeEvidenceJson({
      pointer_type: "operational_alert",
      alert_kind: input.kind,
      ...input.payload,
    });
    await this.db.query(
      `INSERT INTO activity_records (
         id, space_id, user_id, project_id, source_run_id, activity_type, title, content, payload_json,
         occurred_at, created_at, status, updated_at, source_kind, source_trust,
         visibility, owner_user_id, aggregate_key, source_task_id
       ) VALUES (
         $1, $2, $3, $4, $5, 'operational_alert', $6, $7, $8::jsonb,
         $9::timestamptz, $9::timestamptz, 'raw', $9::timestamptz,
         'system_event', 'internal_system', $10, $3, $11, $13
       )
       ON CONFLICT (space_id, aggregate_key) WHERE aggregate_key IS NOT NULL
       DO UPDATE SET user_id = EXCLUDED.user_id,
                     owner_user_id = EXCLUDED.owner_user_id,
                     project_id = EXCLUDED.project_id,
                     source_run_id = EXCLUDED.source_run_id,
                     source_task_id = EXCLUDED.source_task_id,
                     visibility = EXCLUDED.visibility,
                     title = EXCLUDED.title,
                     content = EXCLUDED.content,
                     payload_json = EXCLUDED.payload_json,
                     occurred_at = EXCLUDED.occurred_at,
                     updated_at = EXCLUDED.updated_at,
                     status = CASE WHEN $12::boolean
                                     OR activity_records.title IS DISTINCT FROM EXCLUDED.title
                                     OR activity_records.content IS DISTINCT FROM EXCLUDED.content
                                     OR (activity_records.payload_json - 'attribution') IS DISTINCT FROM (EXCLUDED.payload_json - 'attribution')
                                   THEN 'raw' ELSE activity_records.status END,
                     processed_at = CASE WHEN $12::boolean
                                     OR activity_records.title IS DISTINCT FROM EXCLUDED.title
                                     OR activity_records.content IS DISTINCT FROM EXCLUDED.content
                                     OR (activity_records.payload_json - 'attribution') IS DISTINCT FROM (EXCLUDED.payload_json - 'attribution')
                                   THEN NULL ELSE activity_records.processed_at END,
                     discarded_at = CASE WHEN $12::boolean
                                     OR activity_records.title IS DISTINCT FROM EXCLUDED.title
                                     OR activity_records.content IS DISTINCT FROM EXCLUDED.content
                                     OR (activity_records.payload_json - 'attribution') IS DISTINCT FROM (EXCLUDED.payload_json - 'attribution')
                                   THEN NULL ELSE activity_records.discarded_at END
       WHERE $12::boolean
          OR (activity_records.user_id, activity_records.owner_user_id, activity_records.project_id,
              activity_records.source_run_id, activity_records.source_task_id, activity_records.visibility,
              activity_records.title, activity_records.content, activity_records.payload_json)
             IS DISTINCT FROM
             (EXCLUDED.user_id, EXCLUDED.owner_user_id, EXCLUDED.project_id,
              EXCLUDED.source_run_id, EXCLUDED.source_task_id, EXCLUDED.visibility,
              EXCLUDED.title, EXCLUDED.content, EXCLUDED.payload_json)`,
      [
        randomUUID(),
        input.spaceId,
        input.userId ?? null,
        input.projectId ?? null,
        input.sourceRunId ?? null,
        input.title.slice(0, 512),
        redactEvidenceText(input.message),
        JSON.stringify(payload),
        now,
        input.userId ? "private" : "space_shared",
        aggregateKey(input.dedupeKey),
        (input.resurface ?? "always") === "always",
        input.sourceTaskId ?? null,
      ],
    );
  }

  /**
   * Corrects what an existing alert says, without announcing it: one the person read or dismissed stays so, nothing
   * becomes unread and nothing is created. For a state that changed sooner than its kind may be announced again.
   */
  async amend(input: Pick<OperationalAlertInput, "kind" | "spaceId" | "dedupeKey" | "title" | "message" | "payload">): Promise<void> {
    const payload = sanitizeEvidenceJson({ pointer_type: "operational_alert", alert_kind: input.kind, ...input.payload });
    await this.db.query(
      `UPDATE activity_records SET title=$3,content=$4,payload_json=$5::jsonb,occurred_at=$6,updated_at=$6 WHERE space_id=$1 AND aggregate_key=$2`,
      [input.spaceId, aggregateKey(input.dedupeKey), input.title.slice(0, 512), redactEvidenceText(input.message), JSON.stringify(payload), new Date().toISOString()],
    );
  }

  /**
   * Retires an alert whose condition has cleared. The row stays as history
   * (archived, discarded), so the Inbox no longer shows it and a later alert
   * under the same key starts fresh through the upsert above.
   */
  async clear(spaceId: string, dedupeKey: string): Promise<void> {
    await this.db.query(
      `UPDATE activity_records
          SET status = 'archived', discarded_at = $3, updated_at = $3
        WHERE space_id = $1 AND aggregate_key = $2 AND status <> 'archived'`,
      [spaceId, aggregateKey(dedupeKey), new Date().toISOString()],
    );
  }

  /** Dedupe keys of the live alerts whose key starts with `prefix`, for a sync that retires the stale ones. */
  async liveDedupeKeys(spaceId: string, prefix: string): Promise<string[]> {
    const result = await this.db.query<{ aggregate_key: string }>(
      `SELECT aggregate_key FROM activity_records
        WHERE space_id = $1 AND status <> 'archived' AND starts_with(aggregate_key, $2)`,
      [spaceId, aggregateKeyPrefix + prefix],
    );
    return result.rows.map((row) => row.aggregate_key.slice(aggregateKeyPrefix.length));
  }

  async emitInstance(input: Omit<OperationalAlertInput, "spaceId" | "userId">): Promise<void> {
    const recipients = await this.db.query<{ space_id: string; user_id: string }>(
      `SELECT DISTINCT ON (m.space_id) m.space_id, m.user_id
         FROM space_memberships m
        WHERE m.status = 'active'
          AND m.role IN ('owner', 'admin')
        ORDER BY m.space_id, m.created_at ASC, m.user_id`,
    );
    for (const recipient of recipients.rows) {
      await this.emit({ ...input, spaceId: recipient.space_id, userId: recipient.user_id });
    }
  }
}

export async function safelyEmitOperationalAlert(
  alerts: OperationalAlertPort | null | undefined,
  input: OperationalAlertInput,
): Promise<void> {
  if (!alerts) return;
  try {
    await alerts.emit(input);
  } catch {
    // Alert persistence must not replace the originating failure or retry state.
  }
}

/**
 * The person's newest unread operational alerts they may read. `spaceId` confines them to one Space before they are
 * ordered and cut (the Web personal Assistant model's own read of the Personal Space), so no other Space's alert takes
 * a place among them. Each row names its Space by id, from the alert's own row — never inferred from the Space's name.
 */
export async function readPersonalNotifications(db: Queryable, userId: string, spaceId: string | null = null) {
  return (await readPersonalNotificationRecords(db, userId, spaceId)).map(({ id: _id, ...row }) => row);
}

/**
 * The same alerts, each with its Activity record's id: the internal pointer the Web personal Assistant judges a row's
 * release by, as the formal Activity read judges that record (`personalAccountRead.ts`). Never sent to the browser,
 * the person's card or the model.
 */
export async function readPersonalNotificationRecords(db: Queryable, userId: string, spaceId: string | null = null) {
  const level = contentAccessLevelSql({
    definition: contentResourceDefinition("activity")!, alias: "ar", userExpr: "$1", includeOversight: false,
  });
  const rows = await db.query<{ id: string; title: string | null; space: string; space_id: string; text: string }>(
    `SELECT ar.id,ar.title,s.name AS space,ar.space_id,
            CASE WHEN ${level}='full' THEN left(coalesce(ar.content,''),1000) ELSE '' END AS text
       FROM activity_records ar JOIN spaces s ON s.id=ar.space_id
       JOIN space_memberships m ON m.space_id=ar.space_id AND m.user_id=$1 AND m.status='active'
      WHERE ar.activity_type='operational_alert' AND ar.status='raw'
        AND ($2::varchar IS NULL OR ar.space_id=$2)
        AND ${contentReadSql("activity", "ar", "$1", { includeOversight: false })}
      ORDER BY ar.occurred_at DESC,ar.id DESC LIMIT 10`, [userId, spaceId],
  );
  return rows.rows;
}
