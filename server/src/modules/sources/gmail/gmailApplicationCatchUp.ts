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
import { type GmailApplicationCatchUp, type GmailDigestProposalPayload } from "@rainver/protocol";
import { lockActivePerson } from "../../access/activePerson.js";
import { assertProjectReadableLocked } from "../../projects/access.js";
import type { Queryable } from "../../routeUtils/common.js";
import { hidden, OperationError } from "../../systemActions/operations/errors.js";
import { gmailLockedNow, lockGmailOwner } from "./gmailOwnerLock.js";
import { applicationDailyCheck, nextCatchUpSlot, sameDailyCheck, validGmailDigestTimeZone, type DailyCheck } from "./gmailDigestSchedule.js";
export { applicationDailyCheck, dailyCheckPayload, fallbackCheckSetting, nextCatchUpSlot, sameDailyCheck, type DailyCheck } from "./gmailDigestSchedule.js";
import { dailyCheckText } from "./gmailCardText.js";
import { requestGmailMailboxSync } from "./gmailSyncRequests.js";

/** The first check after switching from frequent checks looks back this far (those were covered by frequent checks). */
export const GMAIL_CATCH_UP_FIRST_LOOKBACK_MS = 24 * 3_600_000;
/** Each window starts this much before the previous one ended: clock skew and Gmail's whole-second `after:`. */
export const GMAIL_CATCH_UP_OVERLAP_MS = 10 * 60_000;

export interface CatchUpRow {
  id: string; status: string; kind: string; local_time: string | null; time_zone: string | null; catch_up_schedule?: unknown;
  covered_until: string | Date; catch_up_next_at: string | Date | null; catch_up_checked_until: string | Date | null;
  catch_up_started_at: string | Date | null; catch_up_last_at: string | Date | null; catch_up_last_found: number; catch_up_partial: boolean;
}

export const ms = (value: string | Date | null) => value === null ? null : new Date(value).getTime();
const isoOrNull = (value: string | Date | null) => value === null ? null : new Date(value).toISOString();

/** Whether the stored check can still be evaluated (a known time zone; a readable rule). */
export function checkUsable(check: DailyCheck | null): check is DailyCheck {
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

// ---------------------------------------------------------------------------
// Heartbeat: start each due daily check
// ---------------------------------------------------------------------------

/** One catch-up check's run key: the rule and the instant the check started (the same at its start and its finish). */
export const catchUpRunKey = (digestId: string, startedAt: string | Date) => `gmail_catch_up:${digestId}:${new Date(startedAt).getTime()}`;

/**
 * Ends a missed-mail check that was stopped before it finished (a pause, an end, a wait on its mailbox or authorization,
 * a new version, a disconnect): every started check run of these rules (all rules: null) whose start is
 * no longer the rule's running check (`catch_up_started_at` cleared or moved on) ends unanswered — never left running,
 * never counted as a success. Run where a stop clears the check, and by the heartbeat as a backstop for any other stop.
 */
export async function closeStoppedCatchUpRuns(db: Queryable, digestIds: string[] | null = null): Promise<number> {
  const { recordSafely } = await import("../../access/workRuns.js");
  let closed = 0;
  await recordSafely(db, async () => {
    closed = (await db.query(`UPDATE work_run_records r SET stage='finished',outcome='unverified',finished_at=clock_timestamp()
       FROM gmail_digests d
      WHERE r.space_id=d.space_id AND r.category='gmail_application_update' AND r.item_id=d.id AND r.stage='started'
        AND r.run_key LIKE 'gmail_catch_up:%' AND ($1::varchar[] IS NULL OR d.id=ANY($1::varchar[]))
        AND (d.catch_up_started_at IS NULL
          OR r.run_key<>'gmail_catch_up:'||d.id||':'||floor(extract(epoch FROM d.catch_up_started_at)*1000)::bigint::text)`,
    [digestIds])).rowCount ?? 0;
  });
  return closed;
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
  const { applicationDigestConsentLive } = await import("./gmailDigestRunAdmission.js");
  if (!payload.replaces_digest_id || payload.replaces_fallback_check === undefined) throw new OperationError("operation_conflict", 409);
  const check = applicationDailyCheck(payload);
  if (check && !checkUsable(check)) throw new OperationError("operation_conflict", 409);
  if (payload.catch_up_schedule != null && !check) throw new OperationError("operation_conflict", 409);
  const spaceId = proposal.space_id;
  try { await assertProjectReadableLocked(db, spaceId, payload.project_id, userId); } catch { throw new OperationError("operation_conflict", 409); }
  if (!await canWriteProject(db, spaceId, payload.project_id, userId))
    throw applyConflict("gmail_digest_applications_unavailable", "You can no longer edit this Project's applications, so this card cannot change its automation.");
  try { await lockActivePerson(db, spaceId, userId); } catch { throw hidden(); }
  await lockGmailOwner(db, { spaceId, userId });
  const connection = (await db.query<{ status: string; agent_read_enabled: boolean; generation: number }>(
    `SELECT status,agent_read_enabled,generation FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [payload.connection_id, spaceId, userId])).rows[0];
  if (!connection) throw hidden();
  if (connection.status !== "active" || !connection.agent_read_enabled || connection.generation !== payload.connection_generation)
    throw applyConflict("gmail_digest_connection_changed", "The Gmail authorization on this card is no longer valid. Check the connection under Connectors → Gmail, then request a new card.");
  const row = (await db.query<CatchUpRow & { space_id: string; owner_user_id: string; grant_id: string | null; project_id: string; gmail_connection_id: string; proposal_id: string; schedule_revision: number }>(
    `SELECT * FROM gmail_digests WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 AND gmail_connection_id=$4 AND project_id=$5 AND kind='application' FOR UPDATE`,
    [payload.replaces_digest_id, spaceId, userId, payload.connection_id, payload.project_id])).rows[0];
  const drafted = payload.replaces_fallback_check;
  // Its schedule and that schedule's revision as drafted: after A → B → A an older card drafted at A is still outdated.
  if (!row || row.status === "ended" || row.proposal_id !== payload.replaces_proposal_id || !sameDailyCheck(applicationDailyCheck(row), drafted)
      || payload.replaces_schedule_revision !== row.schedule_revision)
    throw applyConflict("gmail_digest_changed", "The automation this card changes was ended or changed since it was drafted. Ask for a new card in conversation.");
  if (!await applicationDigestConsentLive(db, row, true))
    throw applyConflict("gmail_digest_consent_ended", "This automation's Gmail permission has ended, so its schedule cannot be changed. Ask for a new card to set it up again.");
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
  await closeStoppedCatchUpRuns(db, [row.id]);
  if (!check && row.status === "active") {
    await db.query(`UPDATE gmail_mailbox_sync_states SET next_poll_at=LEAST(next_poll_at,clock_timestamp()),updated_at=clock_timestamp() WHERE gmail_connection_id=$1`, [row.gmail_connection_id]);
    await requestGmailMailboxSync(db, row.gmail_connection_id, "monitor");
  }
}
