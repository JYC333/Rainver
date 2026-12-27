import { GMAIL_DIGEST_LIMITS, type GmailApplicationUpdateEffect, type GmailCardAudience, type GmailDigestRuntimeBinding, type ScheduleSpec } from "@rainver/protocol";
import { describeScheduleSpec } from "../../scheduler/scheduleSpec.js";
import type { DailyCheck } from "./gmailApplicationCatchUp.js";
import { GMAIL_SYNC_LIMITS } from "./gmailSyncContract.js";
import { type GmailSetupProposalPayload } from "@rainver/protocol";

/** The sentence a card adds about who reads what the shared conversation receives. */
export function gmailCardAudienceText(audience: GmailCardAudience): string {
  const where = audience.kind === "mainline" ? "the Project mainline" : `the Room${audience.room_title ? ` “${audience.room_title}”` : ""}`;
  const more = audience.reader_user_ids.length > audience.reader_names.length ? ` and ${audience.reader_user_ids.length - audience.reader_names.length} more` : "";
  const later = audience.kind === "mainline" ? "everyone who joins this Project later" : "everyone who joins this Room later";
  return `Posted in ${where}, read now by ${audience.reader_names.join(", ")}${more}, and by ${later} (they can read its history).`;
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

/** What the one card tells the owner before they decide (shown only to them). */
export function digestCardSummary(payload: {
  kind: string; mailbox_email: string; local_time: string | null; time_zone: string | null; delivery_schedule?: ScheduleSpec | null; shared?: boolean;
  agent_name?: string; model_label?: string; audience?: GmailCardAudience | null;
}): string {
  const what = payload.kind === "daily" && payload.delivery_schedule
    ? "a summary of your inbox since the previous digest at each time of the rule (each one covers the mail since the previous one, including daylight-saving changes; no search words)"
    : payload.kind === "daily"
    ? "every day, a summary of your inbox since the previous digest (one daily window, including daylight-saving changes; no search words)"
    : "a summary when your Gmail monitors match new mail (each message once)";
  const where = payload.shared ? "delivered only into this conversation, where every member (all of them in this Project) reads it" : "delivered only into this private conversation";
  // ADR 0035 §3: what it runs on, and that a change pauses it instead of switching silently.
  const runtime = payload.agent_name && payload.model_label
    ? ` Runs on ${payload.agent_name} with ${payload.model_label}; if this conversation's Agent, runtime or model changes, the digest pauses until you confirm a new card here.`
    : "";
  return `Mailbox ${payload.mailbox_email}: ${what}${payload.kind === "daily" ? payload.delivery_schedule ? `, ${describeScheduleSpec(payload.delivery_schedule)}` : `, at ${payload.local_time} (${payload.time_zone})` : ""}, ${where}.${runtime}${payload.audience ? ` ${gmailCardAudienceText(payload.audience)}` : ""}`;
}

const EFFECT_LABEL: Record<GmailApplicationUpdateEffect, string> = {
  under_review: "under review", interview: "interview invitations", waitlisted: "waitlist notices", offer: "offers", rejected: "rejections",
  item_progress: "shared application requests and follow-ups, including creating, completing and reopening only their linked Project Tasks and calendar dates. Current and future Project readers see structured steps, without message text",
  submission_received: "received submissions", deadline: "new or moved deadlines", contact: "application email correspondence, including replies without a status change and out-of-office replies",
};

/** What the one card tells the owner before they decide (shown only to them). */
export function applicationUpdatesCardSummary(payload: {
  mailbox_email: string; effects: readonly GmailApplicationUpdateEffect[]; binding: Pick<GmailDigestRuntimeBinding, "agent_name" | "model_label"> | null; change?: boolean; audience?: GmailCardAudience | null; include_sent?: boolean; project_contacts?: boolean; correspondence_progress?: boolean; recover_failed_delivery?: true; backfill_count?: number; recheck?: boolean;
  /** How it looks for missed mail after acceptance (`check` null: every few minutes), and whether the card changes that. */
  schedule?: { check: DailyCheck | null; changed: boolean };
}): string {
  const facts = payload.effects.map((effect) => EFFECT_LABEL[effect]).join(", ");
  // ADR 0036: what runs is chosen on the card, independent of the conversation it was asked in.
  const who = payload.binding ? `${payload.binding.agent_name} on ${payload.binding.model_label}` : "the Agent and model you choose on this card";
  const head = `Mailbox ${payload.mailbox_email}: in the background, ${who} reads each new ${payload.include_sent ? "inbox or sent" : "inbox"} message from acceptance on (no search words; never spam, trash, ${payload.include_sent ? "" : "sent mail, "}drafts or chats; up to ${GMAIL_DIGEST_LIMITS.messagesPerCall} per batch) and records clear facts on the one matching application of this Project — ${facts}.`;
  const where = payload.audience
    // ADR 0035 §1: the mail and the model's own report stay in the owner's private execution conversation.
    ? ` Mail text, the Agent's report and unclear messages stay with you in a private conversation of this Project ("Gmail application updates"). Only the recorded changes on applications shared with the Project (application, change, dates) are posted ${payload.backfill_count || payload.change ? "in the shared conversation named on this card" : "here"}; applications only you can see are never mentioned. ${gmailCardAudienceText(payload.audience)}`
    : " Mail text, the Agent's report and unclear messages stay with you in your private conversation of this Project (\"Gmail application updates\"); nothing is posted anywhere else.";
  const choose = payload.binding ? "" : " No Agent and model is chosen yet: choose one that can run it before accepting.";
  // ADR 0037: launched as that conversation launches its turns; a runtime's explicit fallback report stops the round.
  const fallback = " It runs as your own conversation with that Agent runs. If its runtime reports that it answered with another model, that round stops, posts nothing and you get one notice; what was already handed out before the report cannot be taken back.";
  const recovery = payload.recover_failed_delivery
    ? ` If automatic delivery paused after repeated Run failures and the same mailbox consent is still active, accepting also checks mail since the last successful delivery or the start of that consent, whichever is later. The check looks back up to ${GMAIL_SYNC_LIMITS.recoveryMaxDays} days and up to ${GMAIL_SYNC_LIMITS.recoveryPageSize} recent messages. Previously processed messages keep their recorded outcome.` : "";
  const backfill = payload.backfill_count ? ` You also authorize a one-time private check of the ${payload.backfill_count} distinct ${payload.include_sent ? "incoming or sent" : "incoming"} messages selected in this turn, including older and archived mail. ${payload.recheck ? "Selected previously processed or failed messages are checked again without duplicating facts. Pending reviews stay open." : "Messages already in the ledger keep their outcome."} A unique match and an approved effect are required to record a fact.` : "";
  const contacts = payload.project_contacts && payload.effects.includes("contact")
    ? " On a shared application, current and future Project members can see new contacts’ names, roles and email addresses, plus the date and direction of correspondence. Email text and earlier private contact history stay private." : "";
  const progress = payload.correspondence_progress && payload.effects.includes("contact")
    ? " On shared applications, current and future Project members can also see structured correspondence progress and next steps, including document requirements, page limits, interview and funding updates. No email text is copied." : "";
  // The daily catch-up check (ADR 0034 §1a): said whenever it is on, or when this card changes it.
  const schedule = payload.schedule && (payload.schedule.check || payload.schedule.changed)
    ? `${payload.schedule.changed ? ` Missed mail: from acceptance it is looked for ${dailyCheckText(payload.schedule.check)}.` : ""}${fallbackCheckCardText(payload.schedule.check)}` : "";
  return `${head}${backfill}${where}${contacts}${progress} Accepting, declining or withdrawing, archiving, deleting and sending are never automatic. It runs only on the Agent and model you accept here; changing them is a new card.${fallback}${choose}${payload.change ? " This changes the one existing automation named on this card; other automations of this mailbox and Project stay as they are." : ""}${schedule}${recovery}`;
}

/**
 * The combined card's text: one line per part (on-demand reading, each digest part's own line), what is reused, and
 * the audience whenever reading is new — unless a part's own line already states that same audience (a shared digest
 * or full application part does; a schedule-only part or a kept line does not). Also redrawn when the owner chooses the
 * application part's Agent and model on the card (`gmailApplicationExecution.ts`).
 */
export function gmailSetupSummary(input: {
  onDemandRead: boolean; projectResults?: boolean; mailboxEmail: string; partLines: readonly string[]; reused: readonly string[]; audience: GmailSetupProposalPayload["audience"];
}): string {
  const lines = [
    ...(input.onDemandRead ? [`On request: Agents may read and search ${input.mailboxEmail} in every conversation of this Project (your private conversations, its Rooms and the mainline), 5 messages per page by default and up to 500, until you revoke it; never in another Project. Answers are visible to whoever reads the conversation you asked in, including people who join later and can read its history.`] : []),
    ...(input.projectResults ? [`This Project keeps what is organised from ${input.mailboxEmail} as far as it concerns the Project: decisions, facts and conclusions in its documents, read by everyone who works in it now or joins later. It stands for every Agent, conversation and background organisation here until you revoke it. Members cannot search or open the mail itself; that is a separate permission.`] : []),
    ...input.partLines,
    ...(input.reused.length ? [`Already allowed and kept as is: ${input.reused.join(", ")}.`] : []),
    "Each part is kept, paused and ended on its own under Connectors → Gmail.",
  ];
  const audience = input.audience && (input.onDemandRead || input.projectResults) ? gmailCardAudienceText(input.audience) : null;
  const stated = audience !== null && input.partLines.some((line) => line.includes(audience));
  return lines.map((line) => `• ${line}`).join("\n") + (audience && !stated ? `\n${audience}` : "");
}
