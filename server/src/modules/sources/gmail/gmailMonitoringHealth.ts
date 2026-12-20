/**
 * Whether Gmail monitoring works, judged when it is read: one content-free view of the cursor row, the connection and
 * the rules behind it, used by the owner's page, the conversation tool, the Project's shared list and the alerts
 * (`gmailMonitoringAlerts.ts`), so they cannot disagree.
 *
 * Nothing here is a stored flag. A mailbox is `realtime` only while pushes provably arrive
 * (`gmailPushState`) *and* its last check is current; an overdue or failing check is `delayed` however healthy
 * the last recorded result was, and a mailbox without new mail is simply up to date. While checks fail or wait for a
 * quota or for Google, no interval is given, since none would be kept. A wait — the day's pace or Google's — is over when
 * its time has passed, not when the next check says so; what it held up is still owed until that check is done, and once
 * nothing is owed the leftover record means nothing. A mailbox only daily checks want is judged by the work asked of it,
 * not by its day-long schedule. Reading it starts no sync, sends nothing to Google
 * and changes no permission.
 *
 * Push and check times follow the owner's mail, so `GmailMailboxSyncStatus` is the owner's alone. Everyone else
 * reads `sharedGmailMonitoring`: the mode, the usual interval and who has to act.
 */
import type { ScheduleSpec } from "@rainver/protocol";
import { applicationDailyCheck } from "./gmailApplicationCatchUp.js";
import type { GmailMailboxSyncStatus, GmailSharedMonitoring } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import type { Queryable } from "../../routeUtils/common.js";
import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { gmailCheckIntervalMs, gmailFailingForMs, gmailIdleIntervalMs, gmailPushState, gmailSyncPeersSql, type GmailPushEvidence, type GmailQuotaHold } from "./gmailSyncPace.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";
import { gmailSyncPollWantedSql, gmailSyncWantedSql } from "./gmailSyncRequests.js";

/** A check this far past its due time means the checks themselves stopped (heartbeat 30 s, one Job at a time). */
export const GMAIL_CHECK_OVERDUE_MS = 5 * 60_000;
/**
 * Failing checks read as delayed this long after a check should have succeeded. The mailboxes of one Google account are
 * checked in turns, so it counts from the interval each really has, and one failed attempt alone is never enough.
 */
export const GMAIL_CHECK_FAILING_MS = 10 * 60_000;
/** The owner is told of an automation whose mail waits this long with no round finished since: it is stuck. */
export const GMAIL_STUCK_MAIL_MS = 30 * 60_000;

/**
 * Codes that only this instance's operator can clear: no Gmail OAuth client, Google refusing that client, or a stored
 * credential this instance cannot open (its key file replaced or not restored).
 */
export const GMAIL_OPERATOR_CODES: ReadonlySet<string> = new Set(["gmail_not_configured", "gmail_credential_unreadable", "gmail_oauth_client_rejected"]);

/** How long an ended rule stays listed — to its owner, to its Project and in the status tools — and can still be owed. */
export const GMAIL_ENDED_VISIBLE_DAYS = 30;

/**
 * Who an answer about digest `d` is for: its owner alone (`owner`), or a Project audience (`shared`: the Project's list,
 * a Project conversation others read). A private rule is the owner's own business, so where others read only a rule whose
 * results are shared with the Project can replace one: a private card neither hides a shared rule's ended state from
 * them nor tells them the owner made one.
 */
export type GmailDigestAudience = "owner" | "shared";

/**
 * Digest `d` (ended) was replaced: its owner confirmed a card that set exactly this rule up again
 * (`rebuilt_from_digest_id`, ADR 0039 §3). Another digest of the same kind, mailbox and Project is an independent task
 * and replaces nothing. For a `shared` audience only a shared replacement counts. Nothing is owed for a replaced rule,
 * whatever ended it.
 */
export function gmailDigestReplacedSql(audience: GmailDigestAudience): string {
  return `EXISTS (SELECT 1 FROM gmail_digests later WHERE later.rebuilt_from_digest_id=d.id AND later.space_id=d.space_id
  AND later.owner_user_id=d.owner_user_id ${audience === "shared" ? "AND later.notice_session_id IS NOT NULL " : ""})`;
}
export const GMAIL_DIGEST_REPLACED_SQL = gmailDigestReplacedSql("owner");

/**
 * Digest `d` (any kind) ended because Google refused its mailbox (`gmail_reauth_required`, stored when that happened),
 * within `GMAIL_ENDED_VISIBLE_DAYS`, and its owner still owes it a step: not replaced (for this audience), the mailbox
 * refused still or connected again with reads on, and the owner still an active member who reads its Project. A rule its
 * owner ended by hand, or whose permission ended by the owner's own action or with their access
 * (`gmail_digest_consent_ended` or no code), is ended and owes nothing. A refused one stops being owed once the owner
 * disconnects, turns reads off or turns the Project's Gmail off — durably: those writers rewrite its code to
 * `gmail_digest_consent_ended` (`endGmailAgentReadGrants` with `ownerStopped`), so a later reconnect with reads on
 * does not make it owed again — or once they leave the Project or confirm a new card.
 */
export function gmailDigestOwedSql(audience: GmailDigestAudience): string {
  return `(d.status='ended' AND d.last_error_code='gmail_reauth_required'
  AND d.ended_at>clock_timestamp()-interval '${GMAIL_ENDED_VISIBLE_DAYS} days' AND NOT ${gmailDigestReplacedSql(audience)}
  AND EXISTS (SELECT 1 FROM gmail_connections owed_c WHERE owed_c.id=d.gmail_connection_id
    AND (owed_c.status='reauth_required' OR (owed_c.status='active' AND owed_c.agent_read_enabled)))
  AND EXISTS (SELECT 1 FROM space_memberships owed_m JOIN users owed_u ON owed_u.id=owed_m.user_id AND owed_u.status='active'
    WHERE owed_m.space_id=d.space_id AND owed_m.user_id=d.owner_user_id AND owed_m.status='active')
  AND ${projectReadAccessSql("d.space_id", "d.project_id", "d.owner_user_id")})`;
}
export const GMAIL_DIGEST_OWED_SQL = gmailDigestOwedSql("owner");

/**
 * Application updates a lost Google authorization ended and that their owner still owes a new card
 * (`gmailDigestOwedSql`): only a new card restarts them (ADR 0034). The connection's count, the fault history's
 * `new_card`, the owner's rule list and the owner's own status answers use the `owner` form; the Project's ended list
 * and a Project conversation others read use `GMAIL_REAUTH_ENDED_SHARED_SQL`.
 */
export const GMAIL_REAUTH_ENDED_SQL = `(d.kind='application' AND ${GMAIL_DIGEST_OWED_SQL})`;
export const GMAIL_REAUTH_ENDED_SHARED_SQL = `(d.kind='application' AND ${gmailDigestOwedSql("shared")})`;

/** Digest `d` is stuck: in force, with mail waiting for `GMAIL_STUCK_MAIL_MS` and no round finished since. */
export const GMAIL_DIGEST_STUCK_SQL = `(d.kind='application' AND d.status='active'
  AND (d.last_delivered_at IS NULL OR d.last_delivered_at<clock_timestamp()-interval '${GMAIL_STUCK_MAIL_MS} milliseconds')
  AND EXISTS (SELECT 1 FROM gmail_digest_mail_items i WHERE i.digest_id=d.id AND i.status='pending' AND i.recorded_at<clock_timestamp()-interval '${GMAIL_STUCK_MAIL_MS} milliseconds'))`;

type Time = string | Date | null;
export interface GmailMailboxHealthRow extends GmailPushEvidence {
  gmail_connection_id: string; space_id: string; owner_user_id: string; mailbox_email: string; connection_status: string;
  state: "baseline" | "ok" | "recovering"; recovery_partial: boolean; record_history_id: string | null; lease_until: Time;
  sync_requested_at: Time; next_poll_at: string | Date; retry_not_before: Time; quota_hold: GmailQuotaHold | null; last_attempt_at: Time; last_success_at: Time;
  failure_count: number; last_error_code: string | null; monitoring_since: Time; created_at: string | Date;
  /** Some rule asks for the frequent check (false: its only rules are application updates checking daily, ADR 0034 §1a). */
  wanted: boolean; poll_wanted: boolean; peers: number; active_monitors: number; paused_monitors: number; active_application_updates: number; reauth_ended: number;
  now: string | Date;
}

/** The mailboxes that were ever monitored, with what their health is judged from. `filter` is on `s`/`c` with `$1…`. */
export async function gmailMailboxHealthRows(db: Queryable, filter: string, values: unknown[]): Promise<GmailMailboxHealthRow[]> {
  return (await db.query<GmailMailboxHealthRow>(
    `SELECT s.*,c.mailbox_email,c.status AS connection_status,${gmailSyncWantedSql("c.id")} AS wanted,${gmailSyncPollWantedSql("c.id")} AS poll_wanted,${gmailSyncPeersSql("c.google_subject")} AS peers,
            (SELECT count(*)::int FROM gmail_monitor_rules r WHERE r.gmail_connection_id=c.id AND r.status='active') AS active_monitors,
            (SELECT count(*)::int FROM gmail_monitor_rules r WHERE r.gmail_connection_id=c.id AND r.status='paused') AS paused_monitors,
            (SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND d.kind='application' AND d.status='active') AS active_application_updates,
            (SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND ${GMAIL_REAUTH_ENDED_SQL}) AS reauth_ended,
            clock_timestamp() AS now
       FROM gmail_mailbox_sync_states s JOIN gmail_connections c ON c.id=s.gmail_connection_id WHERE ${filter}`, values)).rows;
}

const ms = (value: Time) => value === null ? null : new Date(value).getTime();
const iso = (value: Time) => value === null ? null : new Date(value).toISOString();
const code = (value: string | null) => value && /^gmail_[a-z_]{1,58}$/.test(value) ? value : null;

/** Since when a successful check is owed: the last one, or when monitoring last (re)started. */
export function gmailLastCheckedMs(row: Pick<GmailMailboxHealthRow, "last_success_at" | "monitoring_since" | "created_at">): number {
  return Math.max(ms(row.last_success_at) ?? 0, ms(row.monitoring_since) ?? ms(row.created_at)!);
}

export function gmailMailboxStatus(config: ServerConfig, row: GmailMailboxHealthRow): GmailMailboxSyncStatus {
  const now = ms(row.now)!;
  const push = gmailPushState(config.gmailPush !== null, row, now);
  const success = ms(row.last_success_at), floor = ms(row.retry_not_before), requested = ms(row.sync_requested_at), poll = ms(row.next_poll_at)!;
  // A request is served before the schedule, but never before the retry floor.
  const due = Math.max(requested === null ? poll : Math.min(poll, requested), floor ?? 0);
  const running = (ms(row.lease_until) ?? 0) > now;
  // The row keeps its hold until a check settles. A hold (the day's pace or Google's wait) ends at its floor: after it, only a
  // check still owed (running, or due by now) counts as held up, and a mailbox with nothing owed is simply waiting.
  const failing = row.failure_count > 0, recorded = failing || floor === null ? null : row.quota_hold;
  const holdOver = recorded !== null && floor! <= now, hold = holdOver ? null : recorded;
  const limited = hold !== null || holdOver && (running || due <= now);
  // Only daily catch-up checks want it: no frequent check is owed, only the waits that keep its push working.
  const dailyOnly = row.wanted && row.poll_wanted === false;
  const interval = dailyOnly ? gmailIdleIntervalMs(push) : gmailCheckIntervalMs(push === "confirmed", row.peers), checked = gmailLastCheckedMs(row), attempted = ms(row.last_attempt_at) ?? 0;
  // A daily-only mailbox is due only when something asks for it (a push, a daily check, its watch's schedule), so its waits
  // and failures are judged from that work, never against its day-long schedule: a held request is late once it waited
  // longer than the longest interval, and failing syncs once they have failed for `GMAIL_CHECK_FAILING_MS`.
  const owedSince = Math.min(poll, requested ?? Infinity), waitedFrom = dailyOnly ? owedSince : Math.max(checked, attempted);
  const late = failing ? dailyOnly ? gmailFailingForMs(row.failure_count, attempted, now) >= GMAIL_CHECK_FAILING_MS
      : (row.failure_count > 1 || now - attempted >= GMAIL_CHECK_FAILING_MS) && now - checked >= interval + GMAIL_CHECK_FAILING_MS
    : !running && (now - due >= GMAIL_CHECK_OVERDUE_MS
      // However good its reason, a wait longer than the longest interval is not normal monitoring.
      || limited && now - waitedFrom >= GMAIL_SYNC_LIMITS.maxPollIntervalMs + GMAIL_CHECK_OVERDUE_MS);
  const started = ms(row.monitoring_since) ?? ms(row.created_at)!;
  const mode = ((): GmailMailboxSyncStatus["mode"] => {
    if (row.connection_status !== "active") return row.wanted || row.active_monitors > 0 || row.reauth_ended > 0 ? "stopped" : "off";
    if (!row.wanted) return "off";
    if (late) return "delayed";
    if (success === null || success < started) return "starting";
    if (row.state !== "ok" || row.record_history_id !== null || (row.sync_requested_at !== null && attempted > success)) return "catching_up";
    return push === "confirmed" && !failing && !limited ? "realtime" : "scheduled";
  })();
  const monitored = mode !== "off" && mode !== "stopped";
  return {
    connection_id: row.gmail_connection_id, state: row.state, mode, push,
    last_push_at: iso(row.last_push_at), push_expires_at: iso(row.watch_expires_at),
    last_success_at: iso(row.last_success_at), last_attempt_at: iso(row.last_attempt_at),
    next_check_at: monitored ? new Date(due).toISOString() : null,
    check_interval_seconds: dailyOnly || failing || limited || mode === "delayed" ? null : Math.round(interval / 1000),
    quota_paced: monitored && recorded === "day" && limited, cooling_down: monitored && hold === "cooldown", failure_count: row.failure_count, recovery_partial: row.recovery_partial,
    last_error_code: row.connection_status === "reauth_required" ? "gmail_reauth_required" : row.connection_status !== "active" ? "gmail_connection_inactive" : code(row.last_error_code), push_error_code: code(row.watch_error_code),
    application_updates_need_new_card: row.reauth_ended,
    ...(dailyOnly && monitored ? { daily_only: true as const } : {}),
  };
}

/** One connection's status, or null when it was never monitored. */
export async function gmailMailboxStatusOf(db: Queryable, config: ServerConfig, connectionId: string): Promise<GmailMailboxSyncStatus | null> {
  const row = (await gmailMailboxHealthRows(db, "c.id=$1", [connectionId]))[0];
  return row ? gmailMailboxStatus(config, row) : null;
}

/**
 * What anyone else may know of a shared automation's monitoring; a pause says nothing of the mailbox. Its confirmed daily
 * catch-up setting (a daily `local_time`/`time_zone` or a time rule, ADR 0034 §1a) is a setting like the interval, not a check time.
 */
export function sharedGmailMonitoring(mailbox: GmailMailboxSyncStatus | null, rule: { status: string; last_error_code: string | null; local_time?: string | null; time_zone?: string | null; catch_up_schedule?: unknown }): GmailSharedMonitoring {
  const check = applicationDailyCheck(rule);
  const daily: { daily_check?: { local_time: string; time_zone: string }; scheduled_check?: ScheduleSpec } = check?.schedule
    ? { scheduled_check: check.schedule }
    : check ? { daily_check: { local_time: check.local_time, time_zone: check.time_zone } } : {};
  const interval = mailbox ? mailbox.check_interval_seconds : check ? null : Math.round(gmailCheckIntervalMs(false, 1) / 1000);
  if (rule.status !== "active") return { mode: "paused", check_interval_seconds: interval, action: rule.last_error_code ? "owner" : "none", ...daily };
  const mode = mailbox?.mode ?? "starting";
  if (mode === "stopped" || mode === "off") return { mode: "delayed", check_interval_seconds: interval, action: "owner", ...daily };
  return { mode: mode === "catching_up" ? "scheduled" : mode, check_interval_seconds: interval, action: mode === "delayed" ? "wait" : "none", ...daily };
}
