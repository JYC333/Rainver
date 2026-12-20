import { randomUUID } from "node:crypto";
import type { InformationAlertRule, InformationAlertSettings, OperationInput } from "@rainver/protocol";
import { HttpError, type Queryable } from "../../routeUtils/common.js";
import { goalPresentationTitleSql } from "../../sources/goals/presentation.js";
import { readablePreferenceTarget } from "../recommendation/preferences.js";
import { validTimeZone } from "./quiet.js";
import { PgJobQueueRepository } from "../../jobs/repository.js";
import { judgeAlert, type DeliveryRow } from "./assess.js";
import { ALERT_DISPATCH_JOB } from "./queue.js";

/**
 * The one writer and reader of a person's alert rules and settings, shared by their own commands (`operations.ts`)
 * and their Web personal Assistant (`assistant.ts`). Rules name only a topic or Source the person reads now; a rule on
 * one they later lose is kept but reported unavailable and never fires (the send re-checks it).
 */

export const RULE_LIMIT = 100;
const refused = (code: string, message: string, status = 422) => new HttpError(status, message, { error: code, code });

type RuleRow = {
  id: string; kind: InformationAlertRule["kind"]; status: "active" | "paused"; urgent: boolean; goal_id: string | null; source_connection_id: string | null;
  target_space_id: string | null; keyword: string | null; created_at: string; updated_at: string;
};

const DEFAULT_SETTINGS = { proactive: true, quiet_enabled: false, quiet_start: "22:00", quiet_end: "07:00", time_zone: "UTC", urgent_during_quiet: true, wechat: false };
export type SettingsRow = typeof DEFAULT_SETTINGS;

export async function settingsRow(db: Queryable, userId: string): Promise<SettingsRow> {
  return (await db.query<SettingsRow>(
    `SELECT proactive, quiet_enabled, quiet_start, quiet_end, time_zone, urgent_during_quiet, wechat FROM information_alert_settings WHERE user_id=$1`, [userId])).rows[0] ?? DEFAULT_SETTINGS;
}

export async function readSettings(db: Queryable, userId: string): Promise<InformationAlertSettings> {
  const row = await settingsRow(db, userId);
  const connected = (await db.query(`SELECT 1 FROM personal_notification_connectors WHERE user_id=$1 AND channel='wechat' AND ready`, [userId])).rows.length > 0;
  return {
    proactive: row.proactive,
    quiet_hours: { enabled: row.quiet_enabled, start: row.quiet_start, end: row.quiet_end, time_zone: row.time_zone },
    urgent_during_quiet: row.urgent_during_quiet,
    channels: { in_app: true, wechat: row.wechat, wechat_connected: connected, email_available: false },
  };
}

export type ChangedBy = "person" | "agent";

/**
 * The person's alert-writer fence, a transaction advisory lock on the person alone: every writer below (the person's
 * page and their Assistant alike) takes it after `lockPersonalReceiptSpace` (users, then membership, `FOR SHARE`) and
 * before reading what it decides on — the same condition, the rule limit, the Assistant's daily budget — so two
 * writes of one person run one after the other, in one lock order, and other people never wait. Re-entrant.
 */
export async function lockAlertWriter(db: Queryable, userId: string) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`information-alert:${userId}`]);
}

export async function writeSettings(db: Queryable, userId: string, personalSpaceId: string, input: OperationInput<"information.alert.settings.set">, by: ChangedBy = "person"): Promise<InformationAlertSettings> {
  if (input.quiet_hours && !validTimeZone(input.quiet_hours.time_zone)) throw refused("information_alert_time_zone_invalid", "Unknown time zone");
  await lockAlertWriter(db, userId);
  const current = await settingsRow(db, userId);
  const next = {
    ...current,
    ...(input.proactive === undefined ? {} : { proactive: input.proactive }),
    ...(input.urgent_during_quiet === undefined ? {} : { urgent_during_quiet: input.urgent_during_quiet }),
    ...(input.wechat === undefined ? {} : { wechat: input.wechat }),
    ...(input.quiet_hours ? { quiet_enabled: input.quiet_hours.enabled, quiet_start: input.quiet_hours.start, quiet_end: input.quiet_hours.end, time_zone: input.quiet_hours.time_zone } : {}),
  };
  await db.query(
    `INSERT INTO information_alert_settings (user_id,space_id,proactive,quiet_enabled,quiet_start,quiet_end,time_zone,urgent_during_quiet,wechat,agent_changed_at,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10 THEN now() END,now())
     ON CONFLICT (user_id) DO UPDATE SET proactive=EXCLUDED.proactive, quiet_enabled=EXCLUDED.quiet_enabled, quiet_start=EXCLUDED.quiet_start,
       quiet_end=EXCLUDED.quiet_end, time_zone=EXCLUDED.time_zone, urgent_during_quiet=EXCLUDED.urgent_during_quiet, wechat=EXCLUDED.wechat,
       agent_changed_at=CASE WHEN $10 THEN now() ELSE information_alert_settings.agent_changed_at END, updated_at=now()`,
    [userId, personalSpaceId, next.proactive, next.quiet_enabled, next.quiet_start, next.quiet_end, next.time_zone, next.urgent_during_quiet, next.wechat, by === "agent"]);
  // Turning proactive alerts off withdraws the proactive ones still waiting; explicit rules are untouched.
  if (input.proactive === false) await withdrawWaiting(db, userId, "basis='proactive'", "proactive_off");
  // Turning WeChat off skips every WeChat reminder of the person's still waiting; the Inbox pointers stay as sent.
  if (input.wechat === false) await skipWaitingWechat(db, userId, "TRUE");
  // New quiet hours or urgent exception: what is held (or a WeChat reminder waiting) is re-run now under them.
  if (input.quiet_hours || input.urgent_during_quiet !== undefined) await rejudgeWaiting(db, userId, "TRUE");
  return readSettings(db, userId);
}

/** The person's rules, each named only while they still read its topic or Source. */
export async function readRules(db: Queryable, userId: string, ruleId?: string): Promise<InformationAlertRule[]> {
  const rows = (await db.query<RuleRow>(
    `SELECT id, kind, status, urgent, goal_id, source_connection_id, target_space_id, keyword, created_at::text AS created_at, updated_at::text AS updated_at
       FROM information_alert_rules WHERE user_id=$1 AND status<>'cancelled' AND ($2::varchar IS NULL OR id=$2) ORDER BY created_at, id`, [userId, ruleId ?? null])).rows;
  const out: InformationAlertRule[] = [];
  for (const r of rows) {
    let name: string | null = null, available = true;
    if (r.goal_id) {
      available = await readablePreferenceTarget(db, userId, "topic", r.target_space_id!, r.goal_id);
      if (available) name = (await db.query<{ title: string | null }>(`SELECT ${goalPresentationTitleSql("g")} AS title FROM source_goals g WHERE g.id=$1`, [r.goal_id])).rows[0]?.title ?? null;
    } else if (r.source_connection_id) {
      available = await readablePreferenceTarget(db, userId, "source", r.target_space_id!, r.source_connection_id);
      if (available) name = (await db.query<{ name: string }>(`SELECT name FROM source_connections WHERE id=$1`, [r.source_connection_id])).rows[0]?.name ?? null;
    }
    out.push({
      id: r.id, kind: r.kind, status: r.status, urgent: r.urgent, goal_id: available ? r.goal_id : null,
      source_connection_id: available ? r.source_connection_id : null, space_id: available ? r.target_space_id : null, keyword: r.keyword,
      target_name: name, available, created_at: new Date(r.created_at).toISOString(), updated_at: new Date(r.updated_at).toISOString(),
    });
  }
  return out;
}

export async function createRule(db: Queryable, userId: string, personalSpaceId: string, input: OperationInput<"information.alert.rule.create">, by: { createdBy: ChangedBy; runId?: string | null }) {
  await lockAlertWriter(db, userId);
  if (input.goal_id && !await readablePreferenceTarget(db, userId, "topic", input.space_id!, input.goal_id)) throw refused("information_alert_target_unavailable", "No such topic among the ones you read", 404);
  if (input.source_connection_id && !await readablePreferenceTarget(db, userId, "source", input.space_id!, input.source_connection_id)) throw refused("information_alert_target_unavailable", "No such Source among the ones you read", 404);
  // The same condition again is the existing rule (resumed when paused or cancelled), never a duplicate. A cancelled one
  // takes a new place under the limit; an active or paused one already holds its place, and is the one reused when a
  // cancelled one shares its condition (a keyword edited onto it).
  const same = (await db.query<{ id: string; status: string; urgent: boolean }>(
    `SELECT id, status, urgent FROM information_alert_rules WHERE user_id=$1 AND kind=$2 AND goal_id IS NOT DISTINCT FROM $3 AND source_connection_id IS NOT DISTINCT FROM $4
        AND lower(keyword) IS NOT DISTINCT FROM lower($5::varchar)
      ORDER BY status='cancelled', updated_at DESC, id LIMIT 1`, [userId, input.kind, input.goal_id ?? null, input.source_connection_id ?? null, input.keyword ?? null])).rows[0];
  if (same?.status === "cancelled") await assertRuleRoom(db, userId);
  if (same) {
    await db.query(`UPDATE information_alert_rules SET status='active', urgent=$3, created_at=CASE WHEN status='cancelled' THEN now() ELSE created_at END, agent_changed_at=CASE WHEN $4 THEN now() ELSE agent_changed_at END, updated_at=now() WHERE id=$1 AND user_id=$2`, [same.id, userId, input.urgent, by.createdBy === "agent"]);
    // A changed urgent mark applies at once to what this rule has waiting, as an edit does (`updateRule`).
    if (same.urgent !== input.urgent) await rejudgeWaiting(db, userId, "rule_id=$2", [same.id]);
    return (await readRules(db, userId, same.id))[0]!;
  }
  await assertRuleRoom(db, userId);
  const id = randomUUID();
  await db.query(
    `INSERT INTO information_alert_rules (id,user_id,space_id,kind,status,urgent,target_space_id,goal_id,source_connection_id,keyword,created_by,run_id,created_at,updated_at)
     VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,$10,$11,now(),now())`,
    [id, userId, personalSpaceId, input.kind, input.urgent, input.goal_id || input.source_connection_id ? input.space_id : null, input.goal_id ?? null,
      input.source_connection_id ?? null, input.keyword ?? null, by.createdBy, by.runId ?? null]);
  return (await readRules(db, userId, id))[0]!;
}

async function assertRuleRoom(db: Queryable, userId: string) {
  const count = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM information_alert_rules WHERE user_id=$1 AND status<>'cancelled'`, [userId])).rows[0]!.n;
  if (count >= RULE_LIMIT) throw refused("information_alert_rule_limit", `At most ${RULE_LIMIT} alert rules`, 409);
}

async function ownRule(db: Queryable, userId: string, ruleId: string) {
  const row = (await db.query<{ kind: string; goal_id: string | null }>(`SELECT kind, goal_id FROM information_alert_rules WHERE id=$1 AND user_id=$2 AND status<>'cancelled' FOR UPDATE`, [ruleId, userId])).rows[0];
  if (!row) throw refused("information_alert_rule_not_found", "No such alert rule", 404);
  return row;
}

export async function ruleExists(db: Queryable, userId: string, ruleId: string) {
  return (await db.query(`SELECT 1 FROM information_alert_rules WHERE id=$1 AND user_id=$2 AND status<>'cancelled'`, [ruleId, userId])).rows.length > 0;
}

export async function updateRule(db: Queryable, userId: string, input: OperationInput<"information.alert.rule.update">, by: ChangedBy = "person") {
  await lockAlertWriter(db, userId);
  const row = await ownRule(db, userId, input.rule_id);
  if (input.keyword !== undefined && row.kind !== "keyword") throw refused("information_alert_rule_keyword_only", "Only a keyword rule has a keyword");
  // A keyword edited onto another live rule's condition would make it twice: refused, the other rule named by nothing.
  // The condition is the one `createRule` reuses: the same keyword (case-insensitive) in the same topic, or anywhere
  // for both; the same keyword in another topic, or anywhere beside one topic, is a different condition.
  if (input.keyword !== undefined && (await db.query(
    `SELECT 1 FROM information_alert_rules WHERE user_id=$1 AND kind='keyword' AND status<>'cancelled' AND id<>$2
        AND goal_id IS NOT DISTINCT FROM $4 AND lower(keyword)=lower($3)`,
    [userId, input.rule_id, input.keyword, row.goal_id])).rows.length) throw refused("information_alert_rule_duplicate", "Another alert rule already has this keyword in this scope", 409);
  await db.query(
    `UPDATE information_alert_rules SET status=COALESCE($3,status), urgent=COALESCE($4,urgent), keyword=COALESCE($5,keyword),
       agent_changed_at=CASE WHEN $6 THEN now() ELSE agent_changed_at END, updated_at=now() WHERE id=$1 AND user_id=$2`,
    [input.rule_id, userId, input.status ?? null, input.urgent ?? null, input.keyword ?? null, by === "agent"]);
  // Pausing stops what this rule queued at once: nothing waiting from it is sent.
  if (input.status === "paused") await withdrawWaiting(db, userId, "rule_id=$2", "rule_paused", [input.rule_id]);
  // A new keyword or urgent mark applies to what this rule already has waiting (queued, held, or a WeChat reminder
  // not yet sent): each is judged again by the latest rule, withdrawn when it no longer matches, and re-run now.
  else if (input.keyword !== undefined || input.urgent !== undefined) await rejudgeWaiting(db, userId, "rule_id=$2", [input.rule_id]);
  return (await readRules(db, userId, input.rule_id))[0]!;
}

export async function cancelRule(db: Queryable, userId: string, ruleId: string, by: ChangedBy = "person") {
  await lockAlertWriter(db, userId);
  await ownRule(db, userId, ruleId);
  await withdrawWaiting(db, userId, "rule_id=$2", "rule_cancelled", [ruleId]);
  await db.query(`UPDATE information_alert_rules SET status='cancelled', agent_changed_at=CASE WHEN $3 THEN now() ELSE agent_changed_at END, updated_at=now() WHERE id=$1 AND user_id=$2`, [ruleId, userId, by === "agent"]);
  return { rule_id: ruleId, cancelled: true as const };
}

/**
 * Withdraws the person's alerts still waiting (queued or held in quiet hours) that match `where`, and skips the WeChat
 * reminder still waiting (busy lock or quiet hours) of each matching one already sent in-app, so no later resume,
 * re-creation or retry sends it; the sent Inbox pointer stays in the history.
 */
export async function withdrawWaiting(db: Queryable, userId: string, where: string, reason: string, params: unknown[] = []) {
  await db.query(
    `UPDATE information_alert_deliveries SET status='withdrawn', withdrawn_reason=$${params.length + 2}, updated_at=now()
      WHERE user_id=$1 AND status IN ('queued','held') AND ${where}`, [userId, ...params, reason]);
  await skipWaitingWechat(db, userId, where, params);
}

/** Skips the person's WeChat reminders still waiting (`queued`, never claimed) on alerts sent in-app that match `where`. */
async function skipWaitingWechat(db: Queryable, userId: string, where: string, params: unknown[] = []) {
  await db.query(
    `UPDATE information_alert_deliveries SET wechat_status='skipped', updated_at=now()
      WHERE user_id=$1 AND status='sent' AND wechat_status='queued' AND ${where}`, [userId, ...params]);
}

/**
 * Judges the person's waiting alerts matching `where` again (`judgeAlert`): one that no longer qualifies is withdrawn
 * (a pending WeChat reminder skipped); the rest get their current priority and reason, and a dispatch Job is queued for
 * each held one or pending WeChat reminder, so it goes out, or is held to the new window's end, under the latest rule
 * and settings rather than waiting for the old window. Dispatch is idempotent (the row lock and the WeChat claim).
 */
async function rejudgeWaiting(db: Queryable, userId: string, where: string, params: unknown[] = []) {
  const rows = (await db.query<DeliveryRow>(
    `SELECT * FROM information_alert_deliveries
      WHERE user_id=$1 AND (status IN ('queued','held') OR (status='sent' AND wechat_status='queued')) AND ${where} ORDER BY id FOR UPDATE`, [userId, ...params])).rows;
  const jobs = new PgJobQueueRepository(db);
  for (const d of rows) {
    const judged = await judgeAlert(db, d);
    if (!judged.ok) {
      if (d.status === "sent") await db.query(`UPDATE information_alert_deliveries SET wechat_status='skipped', updated_at=now() WHERE id=$1 AND wechat_status='queued'`, [d.id]);
      else await db.query(`UPDATE information_alert_deliveries SET status='withdrawn', withdrawn_reason=$2, updated_at=now() WHERE id=$1`, [d.id, judged.blocker]);
      continue;
    }
    if (d.status !== "sent") await db.query(`UPDATE information_alert_deliveries SET priority=$2, reason=$3, updated_at=now() WHERE id=$1`, [d.id, judged.priority, judged.reason]);
    if (d.status !== "queued") await jobs.enqueue({ job_type: ALERT_DISPATCH_JOB, space_id: d.space_id, user_id: userId, payload: { delivery_id: d.id }, max_attempts: 3 });
  }
}
