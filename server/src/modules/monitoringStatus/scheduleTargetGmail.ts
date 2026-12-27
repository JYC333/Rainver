/**
 * Schedule control for Gmail (ADR 0033, ADR 0034): every path is the Gmail module's own, under its owner-only rules.
 *
 * - **Application updates** (`gmail_application_update`). New mail keeps triggering them (mailbox checks, and Gmail push
 *   where it is configured — replies never claim push otherwise). How
 *   they look for missed mail changes only by the owner's card (ADR 0034 §1a), so `schedule.update` drafts that
 *   schedule-only card with any time rule, also one check at a later time (`source.gmail.application_updates.propose`,
 *   `fallback_check` mode `schedule`), and reports it as waiting: nothing changes until the owner accepts, the rule is
 *   never paused for it. After a rule's last check none is due and the mailbox is not switched back to frequent checks
 *   by itself; push, other rules' checks and the watch's renewal go on.
 *   Pause is the generic owner pause; resume is the shared rule's resume under its live consent. Run now makes the
 *   current catch-up slot due at the next Sources heartbeat (its later slots come from its rule, so they do not move), or,
 *   without a catch-up check, asks for one mailbox check now (the mailbox's own pacing and backoff still apply).
 * - **Summaries** (`gmail_digest`). A scheduled summary takes any time rule in any zone with any gap (every 17 minutes,
 *   weekly, a single later delivery after which nothing is due) (`setGmailSummaryScheduleIn`, the `.set_time` semantics:
 *   no card, consent and coverage kept); one plain daily time is stored as its daily time. What bounds a delivery is
 *   checked when it is due: one at a time (a slot reached while one runs waits for it), the per-delivery read limits. Each delivery covers the mail since the previous
 *   one, so slots never repeat or skip mail. Run now asks for one extra delivery (`requestGmailSummaryNowIn`, retried after
 *   a failure until delivered, even with no slot left) and leaves the next slot in place. A new time or a run now keeps
 *   only the hard cooldown of an earlier failure's backoff; an interval given without a zone keeps the summary's zone. Pause and resume are its owner's. A summary of matching mail follows its monitor and has no
 *   clock.
 *
 * Lock order as every Gmail writer: person → owner mutex → connection → digest.
 */
import type { GmailApplicationFallbackCheck, ScheduleControlResult, ScheduleSpec } from "@rainver/protocol";
import { canReadProject } from "../projects/access.js";
import { OperationError } from "../systemActions/operations/errors.js";
import { describeScheduleSpec, InvalidScheduleError, upcomingScheduleSlots } from "../scheduler/scheduleSpec.js";
import { gmailSummaryRule, gmailSummarySpec } from "../sources/gmail/gmailDigestSchedule.js";
import { applicationDailyCheck, type DailyCheck } from "../sources/gmail/gmailApplicationCatchUp.js";
import { dailyCheckText } from "../sources/gmail/gmailCardText.js";
import {
  APPLICATION_DIGEST_CONSENT_LIVE_SQL, authorizeGmailDigestCommand, requestGmailSummaryNowIn, resumeApplicationDigestIn, setGmailDigestStatusIn, setGmailSummaryScheduleIn, type DigestRow,
} from "../sources/gmail/gmailDigests.js";
import { GMAIL_ENDED_VISIBLE_DAYS, gmailDigestReplacedSql } from "../sources/gmail/gmailMonitoringHealth.js";
import { PROJECT_RULE_MAILBOX_FORGOTTEN, PROJECT_RULE_STOPPED } from "../sources/gmail/gmailProjectRules.js";
import {
  ProjectAutomationInvalid, ProjectAutomationNotFound, ProjectAutomationRefusal, checkProjectApplicationAutomationNow, setProjectApplicationAutomationSchedule, setProjectApplicationAutomationStatus,
} from "../sources/gmail/gmailProjectApplicationUpdates.js";
import { ProjectResourceNotFound, ProjectResourceRefusal } from "../projectResources/grantAuthority.js";
import {
  ScheduleTargetRefusal, type ScheduleTargetAdapter, type ScheduleTargetContext, type ScheduleTargetInput, type ScheduleTargetOperation,
} from "./scheduleTargetTypes.js";

type Row = DigestRow & {
  mailbox_email: string | null; catch_up_next_at: string | Date | null; catch_up_started_at: string | Date | null;
  mail_recovery_after: string | Date | null; replaced?: boolean;
};

const notFound = (what: string) => new ScheduleTargetRefusal(409, "schedule_target_not_found", `No such ${what} this conversation can address. Copy category and id from monitoring.status.list; never compose an id.`);
const iso = (value: string | Date | null | undefined) => value ? new Date(value).toISOString() : null;
const person = (ctx: ScheduleTargetContext) => ({ spaceId: ctx.turn.spaceId, userId: ctx.turn.person });
/** How new mail reaches a rule on this server, said only as it is: push only where Gmail push is configured. */
const newMailText = (ctx: ScheduleTargetContext) => ctx.config.gmailPush
  ? "New mail still reaches it as before (Gmail push and mailbox checks)"
  : "New mail still reaches it through scheduled mailbox checks (Gmail push is not configured on this server)";

/** The person's own live digest of `kind`; where others read, only one of this conversation's Project. */
async function ownDigest(ctx: ScheduleTargetContext, id: string, kind: "application" | "summary"): Promise<Row> {
  const row = (await ctx.db.query<Row>(
    `SELECT d.*,c.mailbox_email FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE d.id=$1 AND d.space_id=$2 AND d.owner_user_id=$3 AND d.status<>'ended'`, [id, ctx.turn.spaceId, ctx.turn.person])).rows[0];
  const what = kind === "application" ? "application-update automation of yours" : "Gmail summary of yours";
  if (!row || (kind === "application") !== (row.kind === "application")) throw notFound(what);
  if (ctx.turn.audience === "project_shared" && row.project_id !== ctx.turn.projectId) throw notFound(what);
  return row;
}

/** Gmail's own refusals (`OperationError` 409) as a reason the Agent can relay. */
async function gmailStep<T>(work: () => Promise<T>, reason: string): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof OperationError && error.httpStatus === 409) throw new ScheduleTargetRefusal(409, "schedule_not_permitted", reason);
    throw error;
  }
}

function applicationResult(ctx: ScheduleTargetContext, row: Row, explanation: string, extra: Partial<ScheduleControlResult> = {}): ScheduleControlResult {
  const check = applicationDailyCheck(row);
  const active = row.status === "active";
  // A catch-up slot is a mailbox time: only where its owner alone reads (as `monitoring.status.list` shows it).
  const ownerOnly = ctx.turn.audience !== "project_shared" && row.owner_user_id === ctx.turn.person;
  const spec: ScheduleSpec | null = check ? check.schedule ?? { kind: "calendar", times: [check.local_time], timezone: check.time_zone } : null;
  return {
    ok: true, category: "gmail_application_update", id: row.id, title: (row.mailbox_email && ownerOnly ? `Automatic application updates from Gmail (${row.mailbox_email})` : "Automatic application updates from Gmail").slice(0, 300), status: row.status,
    schedule_description: `${ctx.config.gmailPush ? "New mail triggers it" : "Scheduled mailbox checks find new mail (no Gmail push here)"}; missed mail is looked for ${dailyCheckText(check)}`.slice(0, 400),
    next_run_at: ownerOnly && active ? iso(row.catch_up_next_at) : null,
    upcoming: ownerOnly && active && spec ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: null, ...extra, explanation: explanation.slice(0, 1200),
  };
}

function summaryResult(row: Row, explanation: string, runRequest: ScheduleControlResult["run_request"] = null): ScheduleControlResult {
  const spec = row.kind === "daily" ? gmailSummarySpec(row) : null;
  const active = row.status === "active";
  return {
    ok: true, category: "gmail_digest", id: row.id, title: `Gmail summary of ${row.mailbox_email}`.slice(0, 300), status: row.status,
    schedule_description: spec ? describeScheduleSpec(spec).slice(0, 400) : row.kind === "daily" ? "schedule unreadable" : "when a new-mail monitor of the mailbox matches",
    next_run_at: active && spec ? iso(row.next_run_at) : null,
    upcoming: active && spec ? upcomingScheduleSlots(spec, new Date(), 5).map((d) => d.toISOString()) : [],
    run_request: runRequest, explanation: explanation.slice(0, 1200),
  };
}

/** The Gmail digest commands' own authority: the owner, then their mutex, the connection and the digest (`authorizeGmailDigestCommand`). */
async function lockDigest(ctx: ScheduleTargetContext, id: string) {
  await authorizeGmailDigestCommand(ctx.db, person(ctx), id);
}

/**
 * The application rule this turn addresses:
 * - the person's own live rule (or ended within 30 days), confined in `project_shared` to rules of this Project that post
 *   here or that the Project owns (a private rule is never exposed or changed in a shared conversation);
 * - in a conversation of its Project, a Project rule, or another member's rule posting to it whose owner's consent is
 *   still live (its state only: managing it stays its owner's, ADR 0040 §1); an ended rule of someone else only as the
 *   Project's ended-rules list shows it (`listProjectEndedApplicationAutomations`: a Project rule stopped or detached
 *   from a forgotten mailbox; a member's rule whose Gmail permission ended, not replaced). Any other is not found, so an
 *   id reveals nothing more.
 */
async function addressApplication(ctx: ScheduleTargetContext, id: string): Promise<{ row: Row; owned: boolean }> {
  const own = (await ctx.db.query<Row>(
    `SELECT d.*,c.mailbox_email,(d.status='ended' AND ${gmailDigestReplacedSql(ctx.turn.audience === "project_shared" ? "shared" : "owner")}) AS replaced
       FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id
      WHERE d.id=$1 AND d.space_id=$2 AND d.owner_user_id=$3 AND d.kind='application'
        AND (d.status<>'ended' OR d.ended_at>clock_timestamp()-make_interval(days=>$4))`,
    [id, ctx.turn.spaceId, ctx.turn.person, GMAIL_ENDED_VISIBLE_DAYS])).rows[0];
  if (own && (ctx.turn.audience !== "project_shared" || (own.project_id === ctx.turn.projectId && (own.notice_session_id !== null || own.ownership === "project")))) {
    return { row: own, owned: true };
  }
  if (!ctx.turn.projectId || !await canReadProject(ctx.db, ctx.turn.spaceId, ctx.turn.projectId, ctx.turn.person))
    throw notFound("application-update automation of yours or shared with this Project");
  // The mailbox address is the owner's: never selected for another member.
  const shared = (await ctx.db.query<Row>(
    `SELECT d.*,NULL::text AS mailbox_email,(d.status='ended' AND ${gmailDigestReplacedSql("shared")}) AS replaced
       FROM gmail_digests d
      WHERE d.id=$1 AND d.space_id=$2 AND d.project_id=$3 AND d.kind='application' AND (d.notice_session_id IS NOT NULL OR d.ownership='project')
        AND ((d.status<>'ended' AND (d.ownership='project' OR ${APPLICATION_DIGEST_CONSENT_LIVE_SQL}))
          OR (d.status='ended' AND d.ended_at>clock_timestamp()-make_interval(days=>$4)
            AND ((d.ownership='project' AND d.last_error_code IN ($5,$6))
              OR (d.ownership='personal' AND d.last_error_code IN ('gmail_reauth_required','gmail_digest_consent_ended') AND NOT ${gmailDigestReplacedSql("shared")}))))`,
    [id, ctx.turn.spaceId, ctx.turn.projectId, GMAIL_ENDED_VISIBLE_DAYS, PROJECT_RULE_STOPPED, PROJECT_RULE_MAILBOX_FORGOTTEN])).rows[0];
  if (!shared) throw notFound("application-update automation of yours or shared with this Project");
  return { row: shared, owned: shared.owner_user_id === ctx.turn.person };
}

/** The Project's shared-rule refusals as the schedule tools' reasons. */
async function projectStep<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ProjectAutomationNotFound || error instanceof ProjectResourceNotFound) throw notFound("application-update automation shared with this Project");
    if (error instanceof ProjectAutomationRefusal) throw new ScheduleTargetRefusal(409, error.code === "gmail_digest_project_edit_required" || error.code === "gmail_digest_owner_only" || error.code.startsWith("work_") ? "schedule_not_manager" : error.code, error.detail);
    if (error instanceof ProjectAutomationInvalid) throw new ScheduleTargetRefusal(422, error.code === "gmail_catch_up_schedule_invalid" ? "schedule_invalid" : error.code, error.detail);
    if (error instanceof ProjectResourceRefusal) {
      const code = error.code === "gmail_digest_project_edit_required" ? "schedule_not_manager"
        : error.code === "gmail_catch_up_schedule_invalid" ? "schedule_invalid" : error.code;
      throw new ScheduleTargetRefusal(error.status === 422 ? 422 : 409, code, error.detail);
    }
    throw error;
  }
}

export const gmailApplicationScheduleTarget: ScheduleTargetAdapter = {
  // A shared rule is addressed by every reader of its Project and changed by its editors (ADR 0039 §2); a private one is the owner's alone.
  shared: true,
  async address(ctx, id) { await addressApplication(ctx, id); },
  async prepare(ctx, id, op, input) {
    const { row, owned } = await addressApplication(ctx, id);
    // Ownership is explicit (ADR 0040 §1): a Project rule is the Project's; where a personal rule posts never makes it shared,
    // so nobody but its owner pauses, resumes, retimes or runs it.
    // A Project rule is decided by the work authority for its own Project, from whichever conversation asks (a private one
    // outside it included): the person must manage it there and their Agent be one of that Project's.
    const projectRule = row.ownership === "project";
    // Who may act comes first (the rule is visible here), then what is asked: a refusal never depends on the input.
    if (row.status === "ended") {
      // Only a member's own rule whose Gmail authorization was lost is set up again, by them alone; a Project rule
      // that stopped stays stopped for everyone.
      if (projectRule) throw new ScheduleTargetRefusal(409, "schedule_not_permitted",
        "This Project rule has stopped for good and is not restarted. Set up a new Project rule instead.");
      if (!owned) throw new ScheduleTargetRefusal(409, "schedule_not_manager", row.last_error_code === "gmail_reauth_required"
        ? "This ended rule is another member's own: only they can set it up again, once their mailbox is connected again."
        : "This ended rule was another member's own and stopped for good; nobody restarts it.");
      if (op !== "schedule.update") throw new ScheduleTargetRefusal(409, "schedule_not_permitted",
        "This automation has ended and cannot be paused, resumed or run. If its Gmail authorization was lost and the mailbox is connected again, use schedule.update with its id to set it up again with a schedule.");
      if (row.project_id !== ctx.turn.projectId) throw new ScheduleTargetRefusal(409, "schedule_other_project",
        "Its schedule is changed on your card for its own Project: ask in that Project's conversation (mainline, a Room of it, or a private conversation of it).");
      if (row.replaced) throw new ScheduleTargetRefusal(409, "gmail_digest_already_replaced", "This ended automation has already been replaced by a newer automation. Check monitoring.status.list for the current one.");
      if (row.last_error_code !== "gmail_reauth_required") throw new ScheduleTargetRefusal(409, "gmail_digest_consent_ended", "This automation was stopped on purpose or its permission ended, so it cannot be set up again. Set up a new automation instead.");
      const { grantedFallbackCheck } = await import("../sources/gmail/gmailGrantedApplicationUpdates.js");
      await projectStep(async () => { grantedFallbackCheck(fallbackOf(input), new Date()); });
      return;
    }
    if (projectRule) {
      // The work authority (the person and their Agent, the offer's member limits) first; execute decides it again.
      const { assertManage } = await import("../sources/gmail/gmailProjectApplicationUpdates.js");
      await projectStep(() => assertManage(ctx.db, { spaceId: ctx.turn.spaceId, userId: ctx.turn.person, agentId: ctx.actor.agent_id ?? null }, row, false));
      if (op === "schedule.update") fallbackOf(input);
      return;
    }
    if (!owned) throw new ScheduleTargetRefusal(409, "schedule_not_manager", "This is another member's own rule: only they change it, wherever its results are posted.");
    if (op === "schedule.update") {
      if (row.project_id !== ctx.turn.projectId) throw new ScheduleTargetRefusal(409, "schedule_other_project",
        "Its schedule is changed on the owner's card for its own Project: ask in that Project's conversation (mainline, a Room of it, or a private conversation of it).");
      return;
    }
    if (op === "schedule.set_status" && input.status === row.status) return;
    await gmailStep(() => lockDigest(ctx, id), "This automation cannot be changed now (it ended or its owner's access changed).");
  },
  async execute(ctx, id, op, input) {
    const { row, owned } = await addressApplication(ctx, id);
    if (row.status === "ended") {
      if (!owned) throw new ScheduleTargetRefusal(409, "schedule_not_manager", "This is another member's own rule: only they change it.");
      return draftScheduleCard(ctx, row, input, { rebuild: true });
    }
    if (row.ownership === "project") return executeShared(ctx, row, owned, op, input);
    if (!owned) throw new ScheduleTargetRefusal(409, "schedule_not_manager", "This is another member's own rule: only they change it, wherever its results are posted.");
    if (op === "schedule.update") return draftScheduleCard(ctx, row, input);
    if (op === "schedule.set_status") {
      if (input.status === row.status) return applicationResult(ctx, row, `Already ${row.status}; nothing changed.`);
      if (input.status === "paused") {
        await gmailStep(() => setGmailDigestStatusIn(ctx.db, person(ctx), id, "paused"), "It could not be paused (it ended).");
        return applicationResult(ctx, await ownDigest(ctx, id, "application"),
          "Paused: no mail is processed and no missed-mail check runs until it is resumed. Mail received while paused is not processed after a resume; the owner can ask for a one-time backfill.");
      }
      await gmailStep(() => resumeApplicationDigestIn(ctx.db, person(ctx), id),
        "It cannot be resumed under its current permission (a failure stopped it, its permission ended, or its private conversation was archived): the owner confirms a new card with source.gmail.application_updates.propose.");
      return applicationResult(ctx, await ownDigest(ctx, id, "application"), "Resumed under its live permission: mail from now on is processed; its missed-mail checks start from now.");
    }
    return runApplicationNow(ctx, row);
  },
};

/** The catch-up rule asked for: any time rule as named (`fallback_check` mode `schedule`). */
function fallbackOf(input: ScheduleTargetInput): GmailApplicationFallbackCheck {
  if (!input.schedule) throw new ScheduleTargetRefusal(422, "schedule_invalid", "Name the time rule for its missed-mail check.");
  return { mode: "schedule", schedule: input.schedule };
}

/**
 * A rule shared with this Project, changed by one of its editors (the owner too) within the owner's live Project consent:
 * applied at once as that person, under the owner's locks, never reading mail. Push and every other rule stay.
 */
async function executeShared(ctx: ScheduleTargetContext, row: Row, owned: boolean, op: ScheduleTargetOperation, input: ScheduleTargetInput): Promise<ScheduleControlResult> {
  // The person, and the Agent acting for them: the work authority decides on both (ADR 0040).
  const scope = { spaceId: ctx.turn.spaceId, userId: ctx.turn.person, agentId: ctx.actor.agent_id ?? null };
  const reread = async () => (await addressApplication(ctx, row.id)).row;
  const by = owned ? "" : " The mailbox stays its owner's: nothing of it was read, and the change is recorded as yours.";
  if (op === "schedule.update") {
    const done = await projectStep(() => setProjectApplicationAutomationSchedule(ctx.db, scope, { projectId: row.project_id, digestId: row.id, fallbackCheck: fallbackOf(input) }, { lockAuthority: false }));
    return applicationResult(ctx, await reread(), done.changed
      ? `Changed in place: missed mail is now looked for ${done.description}. ${newMailText(ctx)}, it stays ${done.status}, and the Project's other rules are unchanged.${by}`
      : `That is already its schedule (${done.description}); nothing changed.`);
  }
  if (op === "schedule.set_status") {
    if (input.status === row.status) return applicationResult(ctx, row, `Already ${row.status}; nothing changed.`);
    await projectStep(() => setProjectApplicationAutomationStatus(ctx.db, ctx.config, scope, { projectId: row.project_id, digestId: row.id, status: input.status! }, { lockAuthority: false }));
    return applicationResult(ctx, await reread(), (input.status === "paused"
      ? "Paused for the whole Project: no mail is processed and no missed-mail check runs until an editor resumes it."
      : "Resumed under the owner's live permission: mail from now on is processed; its missed-mail checks start from now.") + by);
  }
  // One check now that leaves the rule's schedule where it is (ADR 0040 §3).
  const done = await projectStep(() => checkProjectApplicationAutomationNow(ctx.db, ctx.config, scope, { projectId: row.project_id, digestId: row.id }, { lockAuthority: false }));
  return applicationResult(ctx, await reread(), done.explanation, { run_request: { job_id: null, status: done.state === "requested" ? "requested" : done.state === "running" ? "due" : "waiting" } });
}

async function draftScheduleCard(ctx: ScheduleTargetContext, row: Row, input: ScheduleTargetInput, options: { rebuild?: boolean } = {}): Promise<ScheduleControlResult> {
  if (!ctx.actor.run_id) throw new ScheduleTargetRefusal(409, "schedule_owner_card_in_conversation", "This change needs an approval card, which is drafted in a conversation of the Project. Ask for it there; nothing changed.");
  const { proposeGmailApplicationUpdates } = await import("../sources/gmail/gmailApplicationUpdates.js");
  const drafted = (await proposeGmailApplicationUpdates(ctx.db, ctx.config, ctx.actor.run_id!, ctx.turn.spaceId,
    // Exactly the rule addressed (ADR 0039 §3): never another automation of the same mailbox and Project.
    {
      mailbox_email: row.mailbox_email!.toLowerCase(), digest_id: row.id, fallback_check: { mode: "schedule", schedule: input.schedule! },
      ...(options.rebuild && row.effects?.length ? { effects: row.effects } : {}),
    } as never, null, options.rebuild ? { preserveRebuildDestination: true } : {})).modelResult as {
    ok: boolean; error?: string; message?: string; already_allowed?: boolean; proposal_id?: string; status?: string; next_step?: string;
  };
  if (!drafted.ok) throw new ScheduleTargetRefusal(drafted.error === "gmail_catch_up_schedule_invalid" ? 422 : 409, drafted.error ?? "schedule_not_permitted",
    drafted.message ?? "The owner's card could not be drafted.");
  const current = options.rebuild ? (await addressApplication(ctx, row.id)).row : await ownDigest(ctx, row.id, "application");
  if (drafted.already_allowed) return applicationResult(ctx, current, drafted.next_step ?? "That is already its schedule; nothing needs confirming.");
  return applicationResult(ctx, current,
    options.rebuild
      ? "Drafted the mailbox owner's confirmation card to recover this ended automation with the requested schedule (keeping the old rule's history). Nothing has changed yet until the owner accepts; declining changes nothing."
      : "Drafted the owner's card to change only how it looks for missed mail. Nothing has changed yet: it keeps its current schedule and keeps running until the owner accepts; declining changes nothing. New mail still triggers it as before.",
    { confirmation: drafted.proposal_id ? { proposal_id: drafted.proposal_id, status: drafted.status ?? "pending" } : null });
}

async function runApplicationNow(ctx: ScheduleTargetContext, row: Row): Promise<ScheduleControlResult> {
  if (row.status !== "active") throw new ScheduleTargetRefusal(409, "schedule_paused", "This automation is paused; resume it before asking for a check.");
  const check: DailyCheck | null = applicationDailyCheck(row);
  if (check) {
    if (row.catch_up_started_at !== null) return applicationResult(ctx, row, "A missed-mail check is already running; its result shows in the automation's status.");
    if (row.mail_recovery_after !== null) throw new ScheduleTargetRefusal(409, "schedule_busy", "The owner's own recovery of missed mail is running; the check waits for it. Ask again once it finished.");
    // The current slot becomes due now; the slot after it is computed from the rule, so the rule's later slots stay.
    await ctx.db.query(`UPDATE gmail_digests SET catch_up_next_at=LEAST(catch_up_next_at,clock_timestamp()),updated_at=clock_timestamp() WHERE id=$1 AND status='active'`, [row.id]);
    return applicationResult(ctx, (await addressApplication(ctx, row.id)).row,
      "A missed-mail check starts at the next Sources heartbeat (within about a minute) and covers mail since the last check. Its rule's following slots stay as they were.",
      { run_request: { job_id: null, status: "due" } });
  }
  const { requestGmailMailboxSync } = await import("../sources/gmail/gmailSyncRequests.js");
  const queued = await requestGmailMailboxSync(ctx.db, row.gmail_connection_id, "monitor");
  return applicationResult(ctx, row, queued
    ? "Asked for one mailbox check now; new mail it finds is processed as usual. The mailbox's own pacing and any failure backoff still apply."
    : "The mailbox check could not be requested now (the mailbox is waiting after a failure or not set up); it is checked again on its own schedule.",
    { run_request: { job_id: null, status: queued ? "requested" : "waiting" } });
}

export const gmailSummaryScheduleTarget: ScheduleTargetAdapter = {
  shared: false,
  async address(ctx, id) { await ownDigest(ctx, id, "summary"); },
  async prepare(ctx, id, op, input) {
    const row = await ownDigest(ctx, id, "summary");
    if (op === "schedule.run_now") {
      if (row.kind !== "daily") throw new ScheduleTargetRefusal(422, "schedule_not_supported", "This summary is sent when a new-mail monitor of the mailbox matches; it has no clock to run now. A scheduled summary can be delivered once now.");
      if (row.status !== "active") throw new ScheduleTargetRefusal(409, "schedule_paused", "This summary is paused; resume it before asking for one now.");
    }
    if (op === "schedule.update") summaryTiming(row, input);
    if (op === "schedule.set_status" && input.status === row.status) return;
    await gmailStep(() => lockDigest(ctx, id), "This summary cannot be changed now (it ended or its permission is no longer live).");
  },
  async execute(ctx, id, op, input) {
    const row = await ownDigest(ctx, id, "summary");
    if (op === "schedule.update") {
      const timing = summaryTiming(row, input);
      await gmailStep(() => setGmailSummaryScheduleIn(ctx.db, person(ctx), id, timing), "Its schedule cannot be changed while its Gmail permission is not live; the owner confirms a new summary card.");
      const updated = await ownDigest(ctx, id, "summary");
      return summaryResult(updated, `Its schedule is now ${describeScheduleSpec(gmailSummarySpec(updated)!)}; it was changed in place (not paused${updated.status === "paused" ? ", and it stays paused" : ""}), and each summary still covers the mail since the previous one, so nothing is repeated or skipped.`);
    }
    if (op === "schedule.run_now") {
      const outcome = await gmailStep(() => requestGmailSummaryNowIn(ctx.db, person(ctx), id), "It cannot deliver now (its Gmail permission is not live); the owner confirms a new summary card.");
      const updated = await ownDigest(ctx, id, "summary");
      // A cooldown after a failure, or a busy conversation, still holds: say when it can start.
      const waitUntil = updated.retry_not_before && new Date(updated.retry_not_before) > new Date() ? iso(updated.retry_not_before) : null;
      const starts = waitUntil ? `at the first Sources heartbeat after ${waitUntil} (the cooldown after its last failed delivery, or a busy conversation, holds until then)` : "at the next Sources heartbeat (within about a minute)";
      const note = outcome === "running" ? "A summary is being delivered right now; nothing more was requested."
        : outcome === "already_requested" ? `A summary now was already requested; it starts ${starts}, and is retried after a failure until one is delivered.`
        : `One summary starts ${starts} with the mail since the previous one; a failed one is retried until it is delivered. Its next scheduled summary is unchanged and then covers only the mail after this one.`;
      return summaryResult(updated, note, { job_id: null, status: outcome === "requested" ? "due" : outcome });
    }
    if (input.status === row.status) return summaryResult(row, `Already ${row.status}; nothing changed.`);
    await gmailStep(() => setGmailDigestStatusIn(ctx.db, person(ctx), id, input.status!), "It cannot be resumed under its current permission; the owner confirms a new summary card.");
    return summaryResult(await ownDigest(ctx, id, "summary"), input.status === "paused" ? "Paused: no summary is delivered until it is resumed." : "Resumed: it is delivered at its next time.");
  },
};

/**
 * A scheduled summary's new timing: one plain daily time stays its daily time (as the Gmail page edits it); any other
 * time rule is its time rule (any gap; a single delivery at a later time). Refused with the reason: an event-triggered
 * summary, a rule that never runs.
 */
function summaryTiming(row: Row, input: ScheduleTargetInput): { local_time: string; time_zone: string } | { schedule: ScheduleSpec } {
  if (row.kind !== "daily") throw new ScheduleTargetRefusal(422, "schedule_not_supported", "This summary is sent when a new-mail monitor of the mailbox matches; it has no time rule. To get mail at set times, ask for a scheduled summary.");
  let spec: ScheduleSpec;
  try { spec = gmailSummaryRule(input.schedule!); } catch (error) {
    if (error instanceof InvalidScheduleError) throw new ScheduleTargetRefusal(422, "schedule_invalid", error.message);
    throw error;
  }
  const oneDailyTime = spec.kind === "calendar" && spec.times.length === 1 && !spec.weekdays && !spec.month_days && !spec.nth_weekdays && !spec.months && !spec.starts_at && !spec.ends_at;
  return oneDailyTime && spec.kind === "calendar" ? { local_time: spec.times[0]!, time_zone: spec.timezone ?? "UTC" } : { schedule: spec };
}

export type { ScheduleTargetOperation };
