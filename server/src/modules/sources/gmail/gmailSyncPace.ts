/**
 * How often a Gmail mailbox is checked, so that short scheduled checks never use up the sync quota that new mail needs.
 *
 * - The base interval follows whether pushes provably arrive (`GMAIL_SYNC_LIMITS`), times the number of monitored
 *   connections of the same Google account: they share one quota (`gmailQuota.ts`), so together they check at the pace of
 *   one mailbox.
 * - Once two thirds of the day's sync quota is used (a very busy mailbox), checks and push wake-ups alike are spaced so that
 *   half of what is left covers the checks until the daily window resets, up to the longest interval. The spacing is
 *   written to the cursor row's retry floor, which every wake-up already honours.
 * - Before each sync, what is left of every quota its requests draw on is checked: too little to make progress, or a wait
 *   Google asked for, puts the sync off until that window or wait ends. Nothing is sent, and it is not a failure.
 * - The floor is only ever that pace or Google's wait. A mailbox whose rules only check daily waits up to a day for its next
 *   scheduled check (`gmailIdleIntervalMs`), but that wait is never written as a floor, so it cannot outlast the quota's
 *   reset or hold off a push, a follow-up, or a rule that wants frequent checks again.
 * - While the day's pace or Google's wait holds, no check interval is promised to anyone (`gmailMonitoringHealth.ts`).
 */
import type { Queryable } from "../../routeUtils/common.js";
import { sourceQuotaGroup } from "../sourceRequestQuota.js";
import { GMAIL_ACCOUNT_QUOTA, GMAIL_OWNER_QUOTA, gmailQuotaGroups } from "./gmailQuota.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";
import { gmailSyncPollWantedSql } from "./gmailSyncRequests.js";

/**
 * A sync-only window inside the account quota (60/min, 2000/day): one full
 * sync (≤ 50 sends incl. watch) fits a minute, and background sync never takes
 * the owner's whole minute or day. A follow-up beyond it waits for the window.
 */
export const GMAIL_SYNC_QUOTA = Object.freeze([{ window: "minute", limit: 50 }, { window: "day", limit: 1500 }] as const);
/** Below this, the rest of the minute is left to other requests and a follow-up waits for the next. */
const MINUTE_RESERVE = 10;

const at = (value: string | Date | null) => value === null ? null : new Date(value).getTime();

export const gmailSyncQuotaKey = (googleSubject: string) => sourceQuotaGroup(`gmail:sync:${googleSubject}`, "gmail-sync");

/** Why a retry floor holds without a failure: the day's request quota, or a wait Google asked for. */
export type GmailQuotaHold = "day" | "cooldown";
/** What a sync may still send: the smallest rest of every quota its requests draw on, and the wait Google asked for. */
export interface GmailSyncAllowance { minuteLeft: number; minuteResetMs: number; dayLeft: number; dayLimit: number; dayResetMs: number; cooldownUntilMs: number | null }

/**
 * What is left now of the sync quota and of the account and owner quotas it shares with the owner's own reads; an elapsed
 * or never used window is whole.
 */
export async function gmailSyncAllowance(db: Queryable, input: { googleSubject: string; ownerUserId: string }, nowMs: number): Promise<GmailSyncAllowance> {
  const shared = gmailQuotaGroups(input);
  const groups = [{ key: gmailSyncQuotaKey(input.googleSubject), windows: GMAIL_SYNC_QUOTA }, { key: shared.account, windows: GMAIL_ACCOUNT_QUOTA }, { key: shared.owner, windows: GMAIL_OWNER_QUOTA }];
  const rows = new Map((await db.query<{ group_key: string; windows_json: Record<string, { limit: number; used: number; reset: number } | undefined>; cooldown_until: string | Date | null }>(
    `SELECT group_key,windows_json,cooldown_until FROM source_request_quota_state WHERE group_key=ANY($1::text[])`, [groups.map((group) => group.key)])).rows
    .map((row) => [row.group_key, row]));
  const reset = (duration: number) => (Math.floor(nowMs / duration) + 1) * duration;
  const result: GmailSyncAllowance = { minuteLeft: Infinity, minuteResetMs: reset(60_000), dayLeft: Infinity, dayLimit: GMAIL_SYNC_QUOTA[1].limit, dayResetMs: reset(86_400_000), cooldownUntilMs: null };
  for (const { key, windows } of groups) {
    const row = rows.get(key), cooldown = at(row?.cooldown_until ?? null);
    if (cooldown !== null && cooldown > nowMs) result.cooldownUntilMs = Math.max(result.cooldownUntilMs ?? 0, cooldown);
    for (const { window, limit } of windows) {
      const state = row?.windows_json[window], live = state !== undefined && state.reset > nowMs;
      const left = live ? Math.max(0, Math.min(state.limit, limit) - state.used) : limit;
      if (window === "minute") { result.minuteLeft = Math.min(result.minuteLeft, left); if (live) result.minuteResetMs = Math.max(result.minuteResetMs, state.reset); }
      else { result.dayLeft = Math.min(result.dayLeft, left); if (live) result.dayResetMs = Math.max(result.dayResetMs, state.reset); }
    }
  }
  return result;
}

/**
 * SQL: the frequently checked connections of one Google account (`$subject` a connection alias' column), across Spaces. A
 * connection whose rules only check daily spends almost none of the shared quota, so it slows no peer's checks.
 */
export function gmailSyncPeersSql(subject: string): string {
  return `(SELECT count(*)::int FROM gmail_connections peer WHERE peer.google_subject=${subject} AND peer.status='active' AND ${gmailSyncPollWantedSql("peer.id")})`;
}

export type GmailPushState = "not_configured" | "starting" | "confirmed" | "unconfirmed" | "renewal_failed" | "expired";
export interface GmailPushEvidence {
  watch_expires_at: string | Date | null; watch_checked_at: string | Date | null; watch_error_code: string | null;
  push_unconfirmed_since: string | Date | null; last_push_at: string | Date | null;
}

/**
 * Whether pushes provably reach this server. A live watch alone proves nothing: it is `confirmed` only by a push received
 * since the last watch, or while that watch is younger than the grace a push may take.
 */
export function gmailPushState(configured: boolean, row: GmailPushEvidence, nowMs: number): GmailPushState {
  if (!configured) return "not_configured";
  if (row.watch_error_code !== null) return "renewal_failed";
  const expires = at(row.watch_expires_at), since = at(row.push_unconfirmed_since);
  if (expires === null || row.watch_checked_at === null) return "starting";
  if (expires <= nowMs) return "expired";
  if (since !== null && nowMs - since >= GMAIL_SYNC_LIMITS.pushGraceMs) return "unconfirmed";
  return row.last_push_at === null ? "starting" : "confirmed";
}

/** Whether to call `users.watch` now: none current or near its end, the daily refresh, a failed call, or unanswered. */
export function gmailWatchDue(configured: boolean, row: GmailPushEvidence & { watch_retry_at: string | Date | null }, nowMs: number): boolean {
  if (!configured) return false;
  const retry = at(row.watch_retry_at), expires = at(row.watch_expires_at), checked = at(row.watch_checked_at);
  if (retry !== null && retry > nowMs) return false;
  if (row.watch_error_code !== null || checked === null || expires === null || expires - nowMs < GMAIL_SYNC_LIMITS.watchRenewBeforeMs) return true;
  return nowMs - checked >= (gmailPushState(configured, row, nowMs) === "unconfirmed" ? GMAIL_SYNC_LIMITS.watchReprobeMs : GMAIL_SYNC_LIMITS.watchRefreshMs);
}

/** The wait after a failed sync with `failures` earlier failures in a row (1 min doubling, up to the longest interval). */
export function gmailSyncBackoffMs(failures: number): number {
  return Math.min(60_000 * 2 ** Math.min(failures, 9), GMAIL_SYNC_LIMITS.maxPollIntervalMs);
}

/**
 * At least how long a run of `failures` failed syncs, the last at `attemptedMs`, has been failing: every retry waited at
 * least its backoff, so the first failure was no later than the last minus the backoffs between them.
 */
export function gmailFailingForMs(failures: number, attemptedMs: number, nowMs: number): number {
  let spent = 0;
  for (let earlier = 0; earlier < failures - 1; earlier += 1) spent += gmailSyncBackoffMs(earlier);
  return nowMs - attemptedMs + spent;
}

/** The scheduled check interval before any quota spacing. */
export function gmailCheckIntervalMs(pushConfirmed: boolean, peers: number): number {
  const base = pushConfirmed ? GMAIL_SYNC_LIMITS.pushedPollIntervalMs : GMAIL_SYNC_LIMITS.pollIntervalMs;
  return Math.min(base * Math.max(1, peers), GMAIL_SYNC_LIMITS.maxPollIntervalMs);
}

/**
 * The wait before the next scheduled sync of a mailbox nothing checks frequently (its rules check daily): long enough to
 * spend no quota on idle checks, short enough to keep Google's push working — about hourly while no push answers the watch
 * (each also looks for new mail), otherwise once a day for the watch's refresh. Pushes, retries and the daily checks wake
 * it sooner.
 */
export function gmailIdleIntervalMs(push: GmailPushState): number {
  return push === "confirmed" || push === "not_configured" ? GMAIL_SYNC_LIMITS.watchRefreshMs : GMAIL_SYNC_LIMITS.watchReprobeMs;
}

/**
 * When the next check is due, and the floor (if any) that also holds pushes and follow-ups until then. The `peers`
 * mailboxes of one account spend one day's quota, so each takes its share of what is left.
 */
export function gmailNextCheck(input: { intervalMs: number; peers: number; allowance: GmailSyncAllowance; more: boolean; nowMs: number }): { nextPollMs: number; floorMs: number | null; hold: GmailQuotaHold | null } {
  const { allowance, nowMs } = input;
  // An idle mailbox's long wait (`gmailIdleIntervalMs`) only says when its next scheduled check is due. It is never a floor:
  // pushes, a daily check's or a recovery's follow-up and a rule that wants frequent checks again still wake it at once.
  const idle = input.intervalMs > GMAIL_SYNC_LIMITS.maxPollIntervalMs;
  let nextPollMs = nowMs + input.intervalMs, floorMs: number | null = null, hold: GmailQuotaHold | null = null;
  if (allowance.dayLeft <= allowance.dayLimit / 3) {
    const spacing = (allowance.dayResetMs - nowMs) * Math.max(1, input.peers) / Math.max(1, Math.floor(allowance.dayLeft / 2));
    // The day's pace holds every wake-up for the spacing alone, never past the longest interval or the quota's reset; it
    // lengthens a frequent check to that floor, and leaves an idle mailbox's later scheduled check where it was.
    floorMs = Math.min(nowMs + Math.min(Math.max(idle ? 0 : input.intervalMs, spacing), GMAIL_SYNC_LIMITS.maxPollIntervalMs), allowance.dayResetMs);
    nextPollMs = idle ? Math.max(nextPollMs, floorMs) : floorMs; hold = "day";
  } else if (input.more && allowance.minuteLeft < MINUTE_RESERVE) floorMs = allowance.minuteResetMs;
  if (allowance.cooldownUntilMs !== null && allowance.cooldownUntilMs > (floorMs ?? nowMs)) {
    floorMs = allowance.cooldownUntilMs; hold = "cooldown";
    nextPollMs = Math.max(nextPollMs, floorMs);
  }
  return { nextPollMs, floorMs, hold };
}

/** Until when a sync that needs `sends` requests to make any progress has to wait, or null when it can start now. */
export function gmailSyncDeferral(allowance: GmailSyncAllowance, sends: number): { untilMs: number; hold: GmailQuotaHold | null } | null {
  const waits: { untilMs: number; hold: GmailQuotaHold | null }[] = [];
  if (allowance.cooldownUntilMs !== null) waits.push({ untilMs: allowance.cooldownUntilMs, hold: "cooldown" });
  if (allowance.dayLeft < sends) waits.push({ untilMs: allowance.dayResetMs, hold: "day" });
  if (allowance.minuteLeft < sends) waits.push({ untilMs: allowance.minuteResetMs, hold: null });
  return waits.reduce<typeof waits[number] | null>((latest, wait) => latest === null || wait.untilMs > latest.untilMs ? wait : latest, null);
}

/** Message reads one sync may plan for beside its `others` requests, so a batch started late in a minute ends by its bound instead of a quota failure. */
export function gmailMessageAllowance(allowance: GmailSyncAllowance, others: number): number {
  return Math.min(GMAIL_SYNC_LIMITS.messagesPerSync, Math.max(1, Math.min(allowance.minuteLeft, allowance.dayLeft) - others));
}
