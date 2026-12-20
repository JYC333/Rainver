/**
 * Pure timing rules of Gmail digests (ADR 0033 phase B). The daily slot uses
 * the Automations cron evaluator (`automations/schedule.ts`) with the owner's
 * IANA time zone, so daylight-saving changes follow the owner's clock. A
 * summary on any time rule (`delivery_schedule`) uses the shared
 * slot engine (`scheduler/scheduleSpec.ts`) in the rule's zone.
 */
import { GMAIL_DIGEST_LIMITS, type ScheduleSpec } from "@rainver/protocol";
import { computeNextRunAt } from "../../automations/schedule.js";
import { dailyScheduleSpec, describeScheduleSpec, nextScheduleSlot, normalizeScheduleSpec, parseScheduleSpec, previousScheduleSlot } from "../../scheduler/scheduleSpec.js";

/** Whether the runtime knows this IANA time zone. */
export function validGmailDigestTimeZone(timeZone: string): boolean {
  try { new Intl.DateTimeFormat("en-US", { timeZone }); return true; } catch { return false; }
}

/** The first `HH:MM` in `timeZone` strictly after `after`. */
export function nextGmailDigestSlot(localTime: string, timeZone: string, after: Date): Date {
  return computeNextRunAt(dailySchedule(localTime, timeZone), after);
}

function dailySchedule(localTime: string, timeZone: string) {
  const [hour, minute] = localTime.split(":").map(Number);
  return { cron: `${minute} ${hour} * * *`, timezone: timeZone };
}

/**
 * A summary's delivery rule: its time rule (`delivery_schedule`), else its daily time in its zone; null for a rule digest
 * or an unreadable stored rule (which then has no next slot and waits for its owner).
 */
export function gmailSummarySpec(row: { local_time?: string | null; time_zone?: string | null; delivery_schedule?: unknown }): ScheduleSpec | null {
  if (row.delivery_schedule !== undefined && row.delivery_schedule !== null) {
    try { return parseScheduleSpec(row.delivery_schedule); } catch { return null; }
  }
  return row.local_time && row.time_zone && validGmailDigestTimeZone(row.time_zone) ? dailyScheduleSpec(row.local_time, row.time_zone) : null;
}

/** The summary's next delivery strictly after `after` (null: no rule or no further slot). */
export function nextGmailSummarySlot(row: Parameters<typeof gmailSummarySpec>[0], after: Date): Date | null {
  const spec = gmailSummarySpec(row);
  return spec ? nextScheduleSlot(spec, after) : null;
}

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v);

/**
 * Whether a requested summary timing (`local_time`/`time_zone`, or `schedule`) is the digest's current one. An interval
 * asked for without its own start is the same rule as the stored one it was anchored from.
 */
export function sameSummaryTiming(current: { local_time?: string | null; time_zone?: string | null; delivery_schedule?: unknown },
  requested: { local_time?: string | null; time_zone?: string | null; schedule?: ScheduleSpec | null }): boolean {
  if (!requested.schedule) return !current.delivery_schedule && current.local_time === requested.local_time && current.time_zone === requested.time_zone;
  const stored = current.delivery_schedule as ScheduleSpec | null | undefined;
  if (!stored) return false;
  if (stored.kind === "interval" && requested.schedule.kind === "interval" && requested.schedule.anchor_at === undefined)
    return canonical({ ...stored, anchor_at: undefined }) === canonical(requested.schedule);
  return canonical(stored) === canonical(requested.schedule);
}

/** Plain description of a summary's timing (content-free). */
export function summaryRuleText(row: Parameters<typeof gmailSummarySpec>[0]): string {
  const spec = gmailSummarySpec(row);
  return spec ? describeScheduleSpec(spec) : "with an unreadable rule";
}

/**
 * A summary rule as stored: normalized now (an interval anchored, a local time resolved), with a slot still ahead. Any
 * gap is accepted — every 17 minutes as well as monthly — and so is a single delivery at a later time (afterwards the
 * summary stays on with nothing due, as an Automation's single run does). There is no floor of our own: what bounds a
 * delivery is checked when it is due — one delivery at a time (a slot reached while one still runs waits for it and then
 * covers the mail since), `GMAIL_DIGEST_LIMITS` per delivery, and the owner's turn in progress. Throws
 * `InvalidScheduleError` with the reason (a rule that never runs).
 */
export function gmailSummaryRule(raw: unknown, now = new Date()): ScheduleSpec {
  return normalizeScheduleSpec(raw, now);
}

/**
 * Read through the due slot, so heartbeat jitter cannot shorten the next
 * window. After a missed slot, catch up to now with a bounded reported gap.
 * The window is at least `windowHours` and at least the rule's gap before this
 * slot, so a weekly or monthly rule covers its whole period. Consecutive
 * windows start where the previous delivered one ended (`coveredUntil`), so
 * several slots a day or a delivery requested in between neither repeat nor
 * skip mail.
 */
export function gmailDigestDailyWindow(
  coveredUntil: Date, now: Date, slot: Date, spec: ScheduleSpec,
): { start: Date; end: Date; gapBefore: boolean } {
  const previousSlot = previousScheduleSlot(spec, slot) ?? new Date(slot.getTime() - GMAIL_DIGEST_LIMITS.windowHours * 3_600_000);
  const following = nextScheduleSlot(spec, slot);
  const end = following && now < following ? slot : now;
  const windowMs = Math.max(GMAIL_DIGEST_LIMITS.windowHours * 3_600_000, slot.getTime() - previousSlot.getTime());
  const earliest = new Date(end.getTime() - windowMs);
  const start = coveredUntil > earliest ? coveredUntil : earliest;
  return { start: start > end ? end : start, end, gapBefore: coveredUntil < earliest };
}

/** Retry floor after the `failures`-th consecutive failure: 15 min doubling, at most 6 h. */
export function gmailDigestRetryDelayMs(failures: number): number {
  return Math.min(6 * 3_600_000, 15 * 60_000 * 2 ** Math.max(0, Math.min(failures, 10) - 1));
}

/**
 * A summary's retry floor once its owner chose a new time or asked for one now. The backoff of an earlier failure
 * (`gmailDigestRetryDelayMs`, counted from that failure) belongs to the old timing and keeps only its first step, the
 * hard cooldown after any failure; a wait that is no failure (a busy conversation) stays where it is. The mailbox's own
 * pacing and quota are its sync state's, never this floor's.
 */
export function retryFloorAfterOwnerTiming(row: { retry_not_before: string | Date | null; failure_count: number; last_error_code: string | null }, now: Date): string | null {
  if (!row.retry_not_before) return null;
  const floor = new Date(row.retry_not_before).getTime();
  if (floor <= now.getTime()) return null;
  if (row.failure_count <= 0 || row.last_error_code === null || row.last_error_code === "gmail_application_mailbox_conflict") return new Date(floor).toISOString();
  const failedAt = floor - gmailDigestRetryDelayMs(row.failure_count);
  const cooled = Math.min(floor, failedAt + gmailDigestRetryDelayMs(1));
  return cooled > now.getTime() ? new Date(cooled).toISOString() : null;
}
