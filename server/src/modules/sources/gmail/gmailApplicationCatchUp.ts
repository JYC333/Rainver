/**
 * The daily catch-up check of an application-update automation (ADR 0034 §1a): instead of the mailbox's check every few
 * minutes, the owner can confirm that this automation looks once a day, at a local time in their time zone, for mail its
 * new-mail trigger (Google's push, or another rule's checks of the same mailbox) missed.
 *
 * - **Setting.** `local_time`/`time_zone` of the `application` digest, or any time rule in `catch_up_schedule` (a
 *   `ScheduleSpec`: every N minutes, several times a day, chosen weekdays, month days, cron lists, a start or end, or one
 *   check at a later time); neither keeps the default frequent checks. A rule's slots follow its time zone (DST included) like the daily time. Only an
 *   owner card writes it: a full card, or a schedule-only card (`schedule_only`) that changes nothing else — the consent,
 *   facts, Agent and model, results destination, coverage and active or paused state stay as they are, and a paused rule
 *   stays paused. It takes effect in the acceptance transaction; pending, declined or failed cards change nothing.
 * - **Mailbox checks.** A mailbox whose only rules are such automations has no frequent check (`gmailSyncPollWantedSql`),
 *   also after a one-time or ended rule's last check: it is never switched back to frequent checks by itself (only an
 *   owner card does that). New mail still triggers it: a push still wakes its sync at once, the watch is renewed on its
 *   own schedule (about hourly while no push answers it, each of which also looks for new mail) and a failed sync still
 *   retries with backoff. Any other rule of the mailbox — a monitor, or an automation of another Project with frequent
 *   checks — keeps the frequent checks for the whole mailbox.
 * - **The check** (`startDueApplicationCatchUps`, Sources heartbeat): at each slot an active automation with a live
 *   consent gets one dated scan of its own window — from the end of the previous check (10 minutes' overlap), never before
 *   its coverage start (`covered_until`: acceptance, a resume) and at most `recoveryMaxDays` back — reusing the rule's
 *   recovery scan (`mail_recovery_after`). The mailbox's ordinary increment runs first; the scan then lists up to
 *   `catchUpPagesPerCheck` pages, skips messages already in the rule's ledger, reads only the headers of the rest and
 *   records eligible ones once (`gmail_digest_mail_items` primary key), which the ordinary delivery then processes. A
 *   missed slot (offline, restart) runs at the next heartbeat and its window reaches back to the last finished check. A
 *   slot reached while a check runs is absorbed into the next slot's window; a rule's last slot waits for it instead.
 *   Window clipped by the bound or more mail than the pages hold is reported as `partial`.
 *
 * Lock order as every Gmail writer: person → owner mutex → connection → digest → sync row.
 */
import { type GmailApplicationCatchUp, type GmailApplicationFallbackCheck, type GmailDigestProposalPayload, type ScheduleSpec } from "@rainver/protocol";
import { describeScheduleSpec, nextScheduleSlot, normalizeScheduleSpec, parseScheduleSpec } from "../../scheduler/scheduleSpec.js";
import type { Pool } from "../../../db/pool.js";
import { withTransaction } from "../../../db/tx.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { assertProjectReadableLocked } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { hidden, OperationError } from "../../systemActions/operations/errors.js";
import { gmailLockedNow, lockGmailOwner } from "./gmailConnections.js";
import { nextGmailDigestSlot, validGmailDigestTimeZone } from "./gmailDigestSchedule.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";
import { requestGmailMailboxSync } from "./gmailSyncRequests.js";

/** The first check after switching from frequent checks looks back this far (those were covered by frequent checks). */
export const GMAIL_CATCH_UP_FIRST_LOOKBACK_MS = 24 * 3_600_000;
/** Each window starts this much before the previous one ended: clock skew and Gmail's whole-second `after:`. */
export const GMAIL_CATCH_UP_OVERLAP_MS = 10 * 60_000;
/** A slot that cannot start because the owner's own recovery scan runs is tried again after this. */
const RECOVERY_BUSY_RETRY_MS = 5 * 60_000;

export interface CatchUpRow {
  id: string; status: string; kind: string; local_time: string | null; time_zone: string | null; catch_up_schedule?: unknown;
  covered_until: string | Date; catch_up_next_at: string | Date | null; catch_up_checked_until: string | Date | null;
  catch_up_started_at: string | Date | null; catch_up_last_at: string | Date | null; catch_up_last_found: number; catch_up_partial: boolean;
}

const ms = (value: string | Date | null) => value === null ? null : new Date(value).getTime();
const isoOrNull = (value: string | Date | null) => value === null ? null : new Date(value).toISOString();

const canonical = (value: unknown): string => JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))) : v);
/**
 * The automation's confirmed catch-up check — daily at a time, or on any recurring time rule — or null for the default
 * frequent checks. (The name stays from when only a daily time existed.)
 */
export type DailyCheck = { local_time: string; time_zone: string; schedule?: undefined } | { schedule: ScheduleSpec; local_time?: undefined; time_zone?: undefined };
export function applicationDailyCheck(row: { local_time?: string | null; time_zone?: string | null; catch_up_schedule?: unknown }): DailyCheck | null {
  if (row.catch_up_schedule !== undefined && row.catch_up_schedule !== null) {
    try { return { schedule: parseScheduleSpec(row.catch_up_schedule) }; } catch { return null; }
  }
  return row.local_time && row.time_zone ? { local_time: row.local_time, time_zone: row.time_zone } : null;
}

/**
 * The setting a card asks for: its daily time, its time rule (normalized now: a local start resolved, an interval
 * anchored, a one-time check at a later time), or null for frequent checks. A rule without a further slot is refused.
 */
export function fallbackCheckSetting(check: GmailApplicationFallbackCheck, now = new Date(), current: DailyCheck | null = null): DailyCheck | null {
  if (check.mode === "frequent") return null;
  if (check.mode === "daily") return { local_time: check.local_time, time_zone: check.time_zone };
  // The rule in force asked for again (an interval without its own start is anchored when first set): it is the same rule.
  if (current?.schedule && canonical(current.schedule) === canonical(check.schedule)) return current;
  if (current?.schedule?.kind === "interval" && check.schedule.kind === "interval" && check.schedule.anchor_at === undefined
    && canonical({ ...current.schedule, anchor_at: undefined }) === canonical(check.schedule)) return current;
  return { schedule: normalizeScheduleSpec(check.schedule, now) };
}
/** Card payload columns for a setting: a daily time, or a time rule (`catch_up_schedule`), or neither. */
export function dailyCheckPayload(check: DailyCheck | null): { local_time: string | null; time_zone: string | null; catch_up_schedule?: ScheduleSpec } {
  if (check?.schedule) return { local_time: null, time_zone: null, catch_up_schedule: check.schedule };
  return { local_time: check?.local_time ?? null, time_zone: check?.time_zone ?? null };
}
export const sameDailyCheck = (a: DailyCheck | null, b: DailyCheck | null) =>
  (a?.local_time ?? null) === (b?.local_time ?? null) && (a?.time_zone ?? null) === (b?.time_zone ?? null)
  && canonical(a?.schedule ?? null) === canonical(b?.schedule ?? null);
/** The check's next slot strictly after `after` (null: its rule has no further slot). */
export function nextCatchUpSlot(check: DailyCheck, after: Date): Date | null {
  return check.schedule ? nextScheduleSlot(check.schedule, after) : nextGmailDigestSlot(check.local_time, check.time_zone, after);
}
/** Whether the stored check can still be evaluated (a known time zone; a readable rule). */
function checkUsable(check: DailyCheck | null): check is DailyCheck {
  return !!check && (check.schedule ? true : validGmailDigestTimeZone(check.time_zone));
}

/**
 * The catch-up columns for an automation that is (or becomes) `status` with `check` from `now`: the next slot while active,
 * where the next window starts, and the end of any check in progress — kept only while the same daily setting stays.
 * `coverageStartMs` is the automation's coverage start after the change; `previous` its setting before.
 */
export function catchUpColumns(input: {
  check: DailyCheck | null; previous: DailyCheck | null; status: "active" | "paused";
  nowMs: number; coverageStartMs: number; checkedUntil: string | Date | null; coverageRestarted: boolean;
}): { catch_up_next_at: string | null; catch_up_checked_until: string | null; keepRunning: boolean } {
  if (!input.check) return { catch_up_next_at: null, catch_up_checked_until: null, keepRunning: false };
  const next = input.status === "active" ? nextCatchUpSlot(input.check, new Date(input.nowMs))?.toISOString() ?? null : null;
  // Already daily, same coverage: the next window continues where the last finished one ended.
  if (input.previous && !input.coverageRestarted && input.checkedUntil !== null)
    return { catch_up_next_at: next, catch_up_checked_until: new Date(Math.max(ms(input.checkedUntil)!, input.coverageStartMs)).toISOString(), keepRunning: true };
  // Coverage starts now (a new rule, a resume, a new consent): nothing before it is checked. Switching from frequent checks:
  // the first daily check also looks at the last day, which frequent checks covered, within the coverage.
  const from = input.coverageRestarted ? input.coverageStartMs : Math.max(input.coverageStartMs, input.nowMs - GMAIL_CATCH_UP_FIRST_LOOKBACK_MS);
  return { catch_up_next_at: next, catch_up_checked_until: new Date(from).toISOString(), keepRunning: false };
}

/**
 * SET columns that stop an automation's daily check where it pauses by itself (its runtime or launch needs a new card) or
 * ends (its consent was revoked, its authorization lost): no next slot, and a check in progress ends with its scan — the
 * recovery window is cleared only when it is that check's (`catch_up_started_at`), so the owner's own failed-delivery
 * recovery is never touched. A resume or a new card restarts the daily check from its own coverage. Every SET expression
 * reads the row as it was, so the order does not matter.
 */
export const GMAIL_CATCH_UP_STOP_SET = `mail_recovery_after=CASE WHEN catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_after END,
  mail_recovery_message_ids=CASE WHEN catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_message_ids END,
  catch_up_next_at=NULL,catch_up_started_at=NULL`;
/**
 * `GMAIL_CATCH_UP_STOP_SET` applied only where `when` (a boolean SQL expression, e.g. a bound parameter) holds: a delivery
 * settlement that pauses the automation by itself (repeated failures, a read limit, repeated model fallbacks) stops the
 * daily check as any other pause does; one that does not pause leaves every column exactly as it was.
 */
export function gmailCatchUpStopSetWhen(when: string): string {
  return `mail_recovery_after=CASE WHEN (${when}) AND catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_after END,
  mail_recovery_message_ids=CASE WHEN (${when}) AND catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_message_ids END,
  catch_up_next_at=CASE WHEN (${when}) THEN NULL ELSE catch_up_next_at END,catch_up_started_at=CASE WHEN (${when}) THEN NULL ELSE catch_up_started_at END`;
}
/** The same where the writer clears every recovery window anyway (an end): only the daily check's own columns. */
export const GMAIL_CATCH_UP_END_SET = "catch_up_next_at=NULL,catch_up_started_at=NULL";

/** The owner's own view of the check (owner-only: it carries check times). */
export function applicationCatchUpStatus(row: CatchUpRow): GmailApplicationCatchUp | undefined {
  const check = row.kind === "application" ? applicationDailyCheck(row) : null;
  if (!check) return undefined;
  const active = row.status === "active";
  return {
    ...(check.schedule ? { schedule: check.schedule } : { local_time: check.local_time, time_zone: check.time_zone }),
    description: (dailyCheckText(check) + (active && check.schedule && row.catch_up_next_at === null && row.catch_up_started_at === null
      ? "; this rule has no further check: new mail still triggers it (push), and only a new card brings back the checks every few minutes" : "")).slice(0, 400), next_at: active ? isoOrNull(row.catch_up_next_at) : null, last_at: isoOrNull(row.catch_up_last_at),
    last_found: row.catch_up_last_found, running: active && row.catch_up_started_at !== null, partial: row.catch_up_partial,
  };
}

/** Plain text of the setting for cards, guidance and status (`check` null: frequent). */
export function dailyCheckText(check: DailyCheck | null): string {
  if (check?.schedule) return describeScheduleSpec(check.schedule);
  return check ? `once a day at ${check.local_time} (${check.time_zone})` : "every few minutes (about every 3 minutes, or 5 while Google's push works)";
}

/**
 * What a card says the setting does — the actual behaviour, also without a working push. It does not depend on whether
 * this instance receives pushes at all, so a card redrawn later says the same.
 */
export function fallbackCheckCardText(check: DailyCheck | null): string {
  if (!check) return " New mail is picked up when Google's push reports it and by a check of the mailbox every few minutes (about every 3 minutes, or 5 while push works), which also catches anything a push missed.";
  const last = check.schedule && (check.schedule.kind === "once" || ("ends_at" in check.schedule && !!check.schedule.ends_at))
    ? " After its last catch-up check no further one runs and the checks every few minutes do not come back by themselves (a new card sets a schedule again): new mail is still picked up on push; while push fails, by Rainver's retry about every hour; without push on this Rainver, only by the mailbox's own sync about once a day." : "";
  return ` New mail is still picked up when Google's push reports it (normally within minutes; never promised as real time). Instead of a mailbox check every few minutes, Rainver looks ${dailyCheckText(check)} for mail missed since the previous catch-up check (overlapping by a few minutes, at most ${GMAIL_SYNC_LIMITS.recoveryMaxDays} days back and up to ${GMAIL_SYNC_LIMITS.catchUpPageSize * GMAIL_SYNC_LIMITS.catchUpPagesPerCheck} messages per check; more is reported as incomplete) and processes it the same way, without duplicates. Without a working push (not available on this Rainver, or failing), new mail can wait until that catch-up check; while push fails Rainver retries setting it up about every hour, and each retry also picks up new mail. Other Gmail rules of this mailbox keep their own checks. Mail received while the automation is paused is not checked.${last}`;
}

/** The card that changes only the schedule (shown only to the owner): what changes, what does not, and when. */
export function scheduleOnlyCardSummary(input: { mailbox_email: string; from: DailyCheck | null; to: DailyCheck | null; paused: boolean }): string {
  return `Mailbox ${input.mailbox_email}: change only how the automatic application updates of this Project look for missed mail — from ${dailyCheckText(input.from)} to ${dailyCheckText(input.to)}.${fallbackCheckCardText(input.to)} Everything else stays as it is: the Gmail permission, the facts it may record, the Agent and model, where results go${input.paused ? ", and its pause: it stays paused, and resuming is a separate step that checks mail from the resume on" : ", and it keeps running"}. Until you accept, it keeps its current schedule; declining changes nothing.`;
}

// ---------------------------------------------------------------------------
// Heartbeat: start each due daily check
// ---------------------------------------------------------------------------

/**
 * Starts the due daily checks: each active automation whose slot passed gets one dated scan of its own window and a sync
 * request. A slot passed while the server was down starts now, reaching back to the last finished check. A previous check
 * still running absorbs this slot (its successor's window starts where it ends); one of the owner's recovery scans makes
 * the slot wait. A lost consent or connection moves only the slot: the automation's own start ends it as before.
 */
export async function startDueApplicationCatchUps(pool: Pool, limit = 20): Promise<number> {
  const due = (await pool.query<{ id: string; space_id: string; owner_user_id: string; gmail_connection_id: string }>(
    `SELECT id,space_id,owner_user_id,gmail_connection_id FROM gmail_digests
      WHERE kind='application' AND status='active' AND catch_up_next_at<=now() ORDER BY catch_up_next_at,id LIMIT $1`, [limit])).rows;
  let started = 0;
  for (const head of due) {
    if (await withTransaction(pool, (tx) => startCatchUp(tx, head))) started += 1;
  }
  return started;
}

async function startCatchUp(db: Queryable, head: { id: string; space_id: string; owner_user_id: string; gmail_connection_id: string }): Promise<boolean> {
  let personActive = true;
  try { await lockActivePerson(db, head.space_id, head.owner_user_id); } catch { personActive = false; }
  await lockGmailOwner(db, { spaceId: head.space_id, userId: head.owner_user_id });
  const connection = (await db.query<{ status: string }>(`SELECT status FROM gmail_connections WHERE id=$1 FOR SHARE`, [head.gmail_connection_id])).rows[0];
  const row = (await db.query<CatchUpRow & { space_id: string; owner_user_id: string; grant_id: string | null; project_id: string; gmail_connection_id: string; mail_recovery_after: string | Date | null }>(
    `SELECT * FROM gmail_digests WHERE id=$1 FOR UPDATE`, [head.id])).rows[0];
  if (!row || row.status !== "active" || row.kind !== "application" || row.catch_up_next_at === null) return false;
  const nowMs = new Date(await gmailLockedNow(db)).getTime();
  if (ms(row.catch_up_next_at)! > nowMs) return false;
  const check = applicationDailyCheck(row);
  if (!checkUsable(check)) {
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=NULL,catch_up_started_at=NULL,updated_at=now() WHERE id=$1`, [row.id]);
    return false;
  }
  // A rule that has no further slot (its end passed) stops after this check.
  const next = nextCatchUpSlot(check, new Date(nowMs))?.toISOString() ?? null;
  const { applicationDigestConsentLive } = await import("./gmailDigests.js");
  if (!personActive || connection?.status !== "active" || !await applicationDigestConsentLive(db, row, true)) {
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=$2,updated_at=now() WHERE id=$1`, [row.id, next]);
    return false;
  }
  if (row.mail_recovery_after !== null) {
    // The previous daily check still runs: this slot's mail is in the next window, which starts where that one ends; a
    // rule's last slot has no next window, so it waits for that check. The owner's own recovery scan runs: this check
    // waits for it rather than replacing it.
    await db.query(`UPDATE gmail_digests SET catch_up_next_at=$2,updated_at=now() WHERE id=$1`,
      [row.id, row.catch_up_started_at !== null && next !== null ? next : new Date(nowMs + RECOVERY_BUSY_RETRY_MS).toISOString()]);
    return false;
  }
  const coverage = ms(row.covered_until)!;
  const from = Math.max(coverage, (ms(row.catch_up_checked_until) ?? coverage) - GMAIL_CATCH_UP_OVERLAP_MS);
  await db.query(`UPDATE gmail_digests SET mail_recovery_after=$2,mail_recovery_message_ids=NULL,catch_up_started_at=$3,catch_up_next_at=$4,
      catch_up_last_found=0,catch_up_partial=false,updated_at=$3 WHERE id=$1`,
    [row.id, new Date(from).toISOString(), new Date(nowMs).toISOString(), next]);
  await requestGmailMailboxSync(db, row.gmail_connection_id, "monitor");
  return true;
}

// ---------------------------------------------------------------------------
// The schedule-only card
// ---------------------------------------------------------------------------

/**
 * Accepting a schedule-only card: the owner's decision changes when the automation looks for missed mail, and nothing
 * else, in this one transaction. The automation must be exactly the one the card was drafted against (its accepted card
 * and its schedule then), its consent still live for its Project and mailbox, the owner still reading and editing the
 * Project. A paused automation stays paused (resuming is its own step and starts coverage then); an active one keeps its
 * coverage, running delivery and pending mail. Switching back to frequent checks ends a daily check in progress; the
 * mailbox's frequent checks start at once.
 */
export async function applyApplicationScheduleCard(input: {
  db: Queryable; proposal: { id: string; space_id: string; owner_user_id: string | null; visibility: string }; userId: string; ownerCardDecision?: boolean;
}, payload: GmailDigestProposalPayload): Promise<{ result_type: "gmail_digest"; result: { digest_id: string; connection_id: string } }> {
  const { db, proposal, userId } = input;
  if (!input.ownerCardDecision || !proposal.owner_user_id || proposal.owner_user_id !== userId || proposal.visibility !== "private") throw hidden();
  const { applyConflict } = await import("./gmailApplicationSharedConversation.js");
  const { canWriteProject } = await import("../../projects/access.js");
  const { applicationDigestConsentLive } = await import("./gmailDigests.js");
  if (!payload.replaces_digest_id || payload.replaces_fallback_check === undefined) throw new OperationError("operation_conflict", 409);
  const check = applicationDailyCheck(payload);
  if (check && !checkUsable(check)) throw new OperationError("operation_conflict", 409);
  if (payload.catch_up_schedule != null && !check) throw new OperationError("operation_conflict", 409);
  const spaceId = proposal.space_id;
  try { await assertProjectReadableLocked(db, spaceId, payload.project_id, userId); } catch { throw new OperationError("operation_conflict", 409); }
  if (!await canWriteProject(db, spaceId, payload.project_id, userId))
    throw await applyConflict("gmail_digest_applications_unavailable", "You can no longer edit this Project's applications, so this card cannot change its automation.");
  try { await lockActivePerson(db, spaceId, userId); } catch { throw hidden(); }
  await lockGmailOwner(db, { spaceId, userId });
  const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number }>(
    `SELECT status,agent_read_enabled,generation FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [payload.connection_id, spaceId, userId])).rows[0];
  if (!connection) throw hidden();
  if (connection.status !== "active" || !connection.agent_read_enabled || connection.generation !== payload.connection_generation)
    throw await applyConflict("gmail_digest_connection_changed", "The Gmail authorization on this card is no longer valid. Check the connection under Connectors → Gmail, then request a new card.");
  const row = (await db.query<CatchUpRow & { space_id: string; owner_user_id: string; grant_id: string | null; project_id: string; gmail_connection_id: string; proposal_id: string; schedule_revision: number }>(
    `SELECT * FROM gmail_digests WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND gmail_connection_id=$4 AND project_id=$5 AND kind='application' FOR UPDATE`,
    [payload.replaces_digest_id, spaceId, userId, payload.connection_id, payload.project_id])).rows[0];
  const drafted = payload.replaces_fallback_check;
  // Its schedule and that schedule's revision as drafted: after A → B → A an older card drafted at A is still outdated.
  if (!row || row.status === "ended" || row.proposal_id !== payload.replaces_proposal_id || !sameDailyCheck(applicationDailyCheck(row), drafted)
      || payload.replaces_schedule_revision !== row.schedule_revision)
    throw await applyConflict("gmail_digest_changed", "The automation this card changes was ended or changed since it was drafted. Ask for a new card in conversation.");
  if (!await applicationDigestConsentLive(db, row, true))
    throw await applyConflict("gmail_digest_consent_ended", "This automation's Gmail permission has ended, so its schedule cannot be changed. Ask for a new card to set it up again.");
  await applyApplicationSchedule(db, row, check, new Date(await gmailLockedNow(db)).getTime());
  return { result_type: "gmail_digest", result: { digest_id: row.id, connection_id: payload.connection_id } };
}

/**
 * Writes only the missed-mail schedule of a locked automation, inside its card's acceptance: a schedule-only card, or the
 * schedule a card that otherwise only adds selected mail carries (`applyGmailDigestCard`). Its consent, facts, Agent and
 * model, destination, coverage, pause and any running delivery stay. A daily check in progress continues under a new daily
 * time; going back to frequent checks ends it and makes the mailbox's next check due now. Every accepted schedule moves
 * `schedule_revision`, so a card drafted against an earlier schedule is refused even once the same time is back.
 */
export async function applyApplicationSchedule(db: Queryable, row: Pick<CatchUpRow, "id" | "status" | "local_time" | "time_zone" | "catch_up_schedule" | "covered_until" | "catch_up_checked_until"> & { gmail_connection_id: string },
  check: DailyCheck | null, nowMs: number): Promise<void> {
  const columns = catchUpColumns({ check, previous: applicationDailyCheck(row), status: row.status === "active" ? "active" : "paused", nowMs, coverageStartMs: ms(row.covered_until)!,
    checkedUntil: row.catch_up_checked_until, coverageRestarted: false });
  await db.query(`UPDATE gmail_digests SET local_time=$2,time_zone=$3,catch_up_schedule=$8::jsonb,catch_up_next_at=$4,catch_up_checked_until=$5,
      catch_up_started_at=CASE WHEN $6 THEN catch_up_started_at ELSE NULL END,
      mail_recovery_after=CASE WHEN NOT $6 AND catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_after END,
      mail_recovery_message_ids=CASE WHEN NOT $6 AND catch_up_started_at IS NOT NULL THEN NULL ELSE mail_recovery_message_ids END,
      schedule_revision=schedule_revision+1,updated_at=$7 WHERE id=$1`,
    [row.id, check?.local_time ?? null, check?.time_zone ?? null, columns.catch_up_next_at, columns.catch_up_checked_until, columns.keepRunning,
      new Date(nowMs).toISOString(), check?.schedule ? JSON.stringify(check.schedule) : null]);
  if (!check && row.status === "active") {
    await db.query(`UPDATE gmail_mailbox_sync_states SET next_poll_at=LEAST(next_poll_at,clock_timestamp()),updated_at=clock_timestamp() WHERE gmail_connection_id=$1`, [row.gmail_connection_id]);
    await requestGmailMailboxSync(db, row.gmail_connection_id, "monitor");
  }
}
