/**
 * `source.gmail.monitoring.status`: the Agent's answer to "is Gmail monitoring working, and is it real-time?".
 *
 * A query of Rainver's own state (`gmailMonitoringHealth.ts`): it sends nothing to Google, releases no mail, records no
 * read and asks for no Gmail read permission, so someone who never allowed Agents to read their mail — or who owns no
 * mailbox — still gets an answer.
 *
 * Who it answers, only in a person's own `manual` turn:
 * - **A conversation nobody else reads** (their private conversation, of a Project or not): their own mailboxes with
 *   address, push and check times and counts, and their application updates with messages waiting.
 * - **A Project conversation others read** whose readers all read the Project (`ownerTurn`): their own application updates
 *   of this Project as anyone may know them — mode, interval, last round, failure code. No address, count, mailbox time,
 *   monitor or other Project reaches the model; the turn instead offers the person (only them) an owner-only panel with
 *   their own details in the same conversation (`owner_view`, `monitoring.status.mine`).
 * - Either way in a Project: other members' *shared* automations of it, as the Project's list shows them (ADR 0034 §8).
 *   A private or ended one is not mentioned, and the answer says that it would not be.
 */
import { describeScheduleSpec } from "../../scheduler/scheduleSpec.js";
import { applicationCatchUpStatus } from "./gmailApplicationCatchUp.js";
import type { GmailConnectionFault, GmailMailboxSyncStatus, GmailMonitoringStatusResult, GmailSharedMonitoring, SystemActionId } from "@rainver/protocol";
import { GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX } from "@rainver/protocol";
import type { ServerConfig } from "../../../config.js";
import { getDbPool } from "../../../db/pool.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { canReadProject } from "../../projects/access.js";
import { projectReadAccessSql } from "../../access/contentAccessSql.js";
import { withQueryableTransaction, type Queryable } from "../../routeUtils/common.js";
import type { RunRecord } from "../../runs/repository.js";
import type { SystemActionExecutor } from "../../systemActions/gateway.js";
import { ownerOnlyConversation, ownerTurn } from "./gmailApplicationUpdates.js";
import { gmailApplicationMailCounts, gmailDigestConsentLive, gmailDigestStatus, type DigestRow } from "./gmailDigests.js";
import {
  GMAIL_ENDED_VISIBLE_DAYS, GMAIL_OPERATOR_CODES, GMAIL_REAUTH_ENDED_SHARED_SQL, GMAIL_REAUTH_ENDED_SQL, gmailDigestReplacedSql, gmailMailboxHealthRows, gmailMailboxStatus,
  sharedGmailMonitoring,
} from "./gmailMonitoringHealth.js";
import { ownerAloneOutsideProject } from "./gmailMonitorProposal.js";
import { listProjectApplicationAutomations, listProjectEndedApplicationAutomations } from "./gmailProjectApplicationUpdates.js";
import { listGmailConnectionFaults } from "./gmailConnectionFaults.js";

const TOOL = "source.gmail.monitoring.status" as const;
const OWN_TURN = "Gmail monitoring status is answered only in a person's own turn, in their private conversation or in a conversation of a Project whose readers all work in it. Ask them to continue there. Do not guess the status.";

type UpdateStatus = GmailMonitoringStatusResult["application_updates"][number];
const iso = (value: string | Date | null) => value === null ? null : new Date(value).toISOString();
const minutes = (seconds: number) => { const n = Math.max(1, Math.round(seconds / 60)); return n === 1 ? "minute" : `${n} minutes`; };

const PUSH_REASON: Record<Exclude<GmailMailboxSyncStatus["push"], "confirmed">, string> = {
  not_configured: "this Rainver instance has no Gmail push set up (its operator does that)",
  starting: "Google was asked for push notifications and none has arrived yet",
  unconfirmed: "Google's push notifications are set up but are not arriving (the operator checks the Pub/Sub subscription)",
  renewal_failed: "renewing Google's push notifications failed and is retried",
  expired: "Google's push notifications expired and are being renewed",
};

/** Why only the operator can help, per operator code (`GMAIL_OPERATOR_CODES`). */
const OPERATOR_REASON: Record<string, string> = {
  gmail_not_configured: "this Rainver instance has no Gmail OAuth set up",
  gmail_credential_unreadable: "this Rainver instance cannot open the stored Google authorization, usually because its key file (secrets/provider_keys.key) was replaced or not restored with the database",
  gmail_oauth_client_rejected: "Google refuses this Rainver instance's own Gmail OAuth client (its client ID or secret is wrong, deleted or disabled), so no access can be renewed",
};

/** The one sentence an Agent may repeat about the owner's mailbox, so that it never claims more than is known. */
export function explainGmailMailbox(status: GmailMailboxSyncStatus): string {
  const every = status.check_interval_seconds === null ? null : minutes(status.check_interval_seconds);
  const last = status.last_success_at ? `Last successful check ${status.last_success_at}.` : "No check has succeeded yet.";
  const next = status.next_check_at ? ` Next check due ${status.next_check_at}.` : "";
  const failed = status.failure_count > 0 ? ` The last ${status.failure_count === 1 ? "attempt" : `${status.failure_count} attempts`} failed (${status.last_error_code ?? "unknown"}); ${status.last_error_code !== null && GMAIL_OPERATOR_CODES.has(status.last_error_code) ? "it is retried, but cannot succeed until the cause below is fixed" : "it retries by itself"}.` : "";
  const limit = status.cooling_down ? " Google asked Rainver to wait, so nothing is checked before the next check is due." : status.quota_paced ? " Checks are spaced out so that today's Google request allowance lasts." : "";
  const partial = status.recovery_partial ? " An earlier gap was too large to check completely: some older mail may have been missed." : "";
  const operator = status.last_error_code !== null && GMAIL_OPERATOR_CODES.has(status.last_error_code)
    ? ` This is not the mailbox or its owner: ${OPERATOR_REASON[status.last_error_code] ?? "this Rainver instance cannot use the mailbox's authorization"}. Only the person who runs the instance can fix it; reconnecting does not help until then, and checks resume by themselves afterwards.` : "";
  const owed = status.application_updates_need_new_card;
  switch (status.mode) {
    case "off": return status.last_error_code === "gmail_reauth_required"
      ? "Nothing is monitored on this mailbox now, and Google no longer accepts its connection: the owner reconnects it under Connectors → Gmail before anything can be read or monitored again."
      : status.last_error_code === "gmail_connection_inactive" ? "Nothing is monitored on this mailbox: its owner disconnected it. Reconnecting under Connectors → Gmail restores on-demand reads; nothing that ended restarts by itself."
      : status.last_error_code !== null && GMAIL_OPERATOR_CODES.has(status.last_error_code) ? `Nothing is monitored on this mailbox now.${operator}`
      : owed > 0
      ? `The mailbox is connected, but nothing is monitored on it now: ${owed === 1 ? "an automatic application update" : `${owed} automatic application updates`} ended when Google refused the earlier connection, and reconnecting does not restart ${owed === 1 ? "it" : "them"}. Only you set each up again: in its Project's conversation, schedule.update with its id drafts your card to confirm. Reading mail on request works meanwhile.`
      : "Nothing is monitored on this mailbox: no active new-mail monitor or application update. That is not a fault.";
    case "stopped": return (status.last_error_code === "gmail_reauth_required" ? "Stopped. Google no longer accepts this mailbox's connection." : "Stopped. The owner disconnected this mailbox.") + " The owner reconnects it under Connectors → Gmail. Application updates that ended with it need a new card.";
    case "starting": return `Just started. ${last}${failed}${limit}${next} Whether it is real-time is known after the first check.`;
    case "delayed": return `Not working normally: checks are late or failing. ${last}${failed}${limit}${next}${partial}${operator} New mail since then may not have been noticed yet.`;
    case "catching_up": return `Working, but behind: a backlog of mail is checked in parts. ${last}${failed}${limit}${next}${partial} Do not call it real-time until it has caught up.`;
    case "realtime": return status.daily_only
      ? `Working in real time. Push notifications arrive (last received ${status.last_push_at}). There is no check every few minutes: the only rules here are application updates that look on their own schedule (once a day or another time rule) for mail whose notification was lost. ${last}${partial} No new mail is not a fault.`
      : `Working in real time. Push notifications arrive (last received ${status.last_push_at}), and ${every ? `a check about every ${every}` : "a regular check"} finds mail whose notification is lost. ${last}${partial} No new mail is not a fault.`;
    default: {
      if (status.daily_only) {
        const why = status.failure_count > 0 ? "the last check did not complete normally"
          : status.quota_paced ? "checks are spaced out so that today's Google request allowance lasts"
          : status.cooling_down ? "Google asked Rainver to wait before its next request"
          : status.push === "confirmed" ? "a check it owes is due and runs by itself" : PUSH_REASON[status.push];
        // Only a push that is set up but not answering is asked for again about hourly (`gmailIdleIntervalMs`); without push
        // on this instance nothing is retried, and the mailbox is looked at about once a day.
        const retry = status.push === "confirmed" ? "" : status.push === "not_configured"
          ? " Push is not set up on this instance, so it is not retried: new mail can wait until their next missed-mail check."
          : " While push is not working, setting it up is asked for again about every hour, and each attempt also looks for new mail.";
        return `Working, but not real-time: ${why}. There is no check every few minutes: the only rules here are application updates that look for missed mail on their own schedule (once a day or another time rule), so new mail can wait until their next missed-mail check.${retry} ${last}${failed}${next}${partial}`;
      }
      const reason = status.failure_count > 0 ? "the last check did not complete normally"
        : status.quota_paced ? "checks are spaced out so that today's Google request allowance lasts"
        : status.cooling_down ? "Google asked Rainver to wait before its next request"
        : every === null || status.push === "confirmed" ? "a wait Google asked for has ended and the check it held up is due; it runs by itself" : PUSH_REASON[status.push];
      return `Working, but not real-time: ${reason}. ${every ? `New mail is found by a check about every ${every}.` : "Until this passes new mail is found later than usual: promise no interval."} ${last}${failed}${next}${partial}`;
    }
  }
}

/** The same for a rule, in words anyone who may see the rule may read. */
export function explainSharedMonitoring(monitoring: GmailSharedMonitoring | null, rule: { status: string; last_error_code: string | null }, mailboxConnected?: boolean): string {
  if (rule.status === "ended" || !monitoring) return explainEndedRule(rule.last_error_code === "gmail_reauth_required" ? "authorization_lost" : "stopped", mailboxConnected === true, true);
  const every = monitoring.check_interval_seconds === null ? null : minutes(monitoring.check_interval_seconds);
  const daily = monitoring.daily_check ? `once a day at ${monitoring.daily_check.local_time} (${monitoring.daily_check.time_zone})`
    : monitoring.scheduled_check ? describeScheduleSpec(monitoring.scheduled_check) : null;
  // Mail of the paused time is never checked on resume (ADR 0034 §1); the owner's one-time backfill is the safe path for it.
  const gap = " Mail received while it is paused is not processed after a resume; for that period the mailbox owner can ask for a one-time backfill of the selected messages.";
  if (monitoring.mode === "paused") return (monitoring.action === "owner"
    ? `Paused because of a problem (${rule.last_error_code}). Its owner resumes it on a new card.` : "Paused by a person. It checks no mail until someone resumes it.") + gap;
  const rounds = rule.last_error_code ? ` Its latest round failed (${rule.last_error_code}) and is retried.` : "";
  const safeguard = daily ? (every ? `a check about every ${every} and a catch-up check ${daily}` : `a catch-up check ${daily}`) : every ? `a check about every ${every}` : "a regular check";
  if (monitoring.mode === "realtime") return `New mail reaches it in real time, with ${safeguard} for mail whose notification was lost.${rounds}`;
  if (monitoring.mode === "starting") return `Just started; its first check has not finished.${daily ? ` Missed mail is looked for ${daily}.` : ""}${rounds}`;
  if (monitoring.mode === "delayed") return `New mail is not reaching it normally: checks are late, failing or stopped. ${monitoring.action === "owner" ? "The mailbox owner has to reconnect Gmail." : "It retries by itself."}${rounds}`;
  // Shared readers learn neither the mailbox's push nor its other rules: without an interval the cause may be push, or the
  // limits and retries of another rule's frequent checks, so no cause and no interval is named.
  if (daily && !every) return `Not real time for now, and no interval can be promised: new mail can wait until its catch-up check ${daily}.${rounds}`;
  return (every ? `New mail reaches it by a check about every ${every}, not in real time.${daily ? ` Missed mail is also looked for ${daily}.` : ""}` : "New mail reaches it, but later than usual: its checks are limited or retried for now. Promise no interval.") + rounds;
}

/** What the conversation tool lists at most per section; past that `truncated` names the section. */
/** The most Projects whose shared rules one Space-wide read lists; past it the read says it was truncated. */
const GMAIL_SCOPE_PROJECTS = 200;
export const GMAIL_STATUS_LIMITS = Object.freeze({ mailboxes: 20, applicationUpdates: 20, projectAutomations: GMAIL_PROJECT_APPLICATION_AUTOMATIONS_MAX });
export type GmailStatusSection = "mailboxes" | "application_updates" | "project_automations";
type MailboxEntry = NonNullable<GmailMonitoringStatusResult["mailboxes"]>[number];

/** The state both status tools answer from, read in the person's own turn under each section's read rule, then bounded. */
export interface GmailMonitoringState {
  alone: boolean; project: boolean;
  /** Only where the person alone reads: every connection of theirs in this Space, monitored or not. */
  mailboxes: (MailboxEntry & { connection_id: string })[] | undefined;
  updates: UpdateStatus[]; others: UpdateStatus[];
  /** Sections that had more than their bound: what was cut is real and is said to be there. */
  truncated: GmailStatusSection[];
  faults: boolean;
}

/** The signed-in person's own view (their owner-only panel), optionally narrowed to one Project they read. */
export interface GmailOwnerView { person: string; projectId: string | null }

/**
 * Reads what the person may be told in this turn, each section authorized and filtered before it is bounded, so a
 * bound never hides something the person may see behind something they may not. `limits` is the most each section
 * lists; one more row is read to know whether it was reached. Null when the turn is not the person's own.
 */
export async function readGmailMonitoringState(db: Queryable, config: ServerConfig, subject: string | GmailOwnerView, spaceId: string,
  limits: { mailboxes: number; applicationUpdates: number; projectAutomations: number }): Promise<GmailMonitoringState | null> {
  return withQueryableTransaction(db, async (tx) => {
    // A Run: what its turn's audience may be told. An owner view (`monitoring.status.mine`): the signed-in person's own
    // state as only they read it, in the Project they read (or none) — it reaches their browser, never a model.
    let turn: { projectId: string } | null;
    let person: string | null;
    let alone: boolean;
    if (typeof subject === "string") {
      const owned = await ownerTurn(tx, subject, spaceId, "SHARE", true);
      turn = owned;
      person = owned?.owner ?? await privateTurnOwner(tx, subject, spaceId);
      alone = !owned || ownerOnlyConversation(owned);
    } else {
      try { await lockActivePerson(tx, spaceId, subject.person); } catch { return null; }
      person = subject.person;
      // An explicit Project the person does not read (left, deleted, never a member) answers nothing — never their
      // Space-wide state in its place.
      if (subject.projectId && !await canReadProject(tx, spaceId, subject.projectId, person)) return null;
      turn = subject.projectId ? { projectId: subject.projectId } : null;
      alone = true;
    }
    if (!person) return null;
    // The Agent answering a Run: what it may offer to do is the person's decision intersected with that Agent (ADR 0040 §1).
    const agentId = typeof subject === "string"
      ? (await tx.query<{ agent_id: string | null }>(`SELECT agent_id FROM runs WHERE id=$1 AND space_id=$2`, [subject, spaceId])).rows[0]?.agent_id ?? null : null;
    const truncated: GmailStatusSection[] = [];
    // Every connection of the person in this Space, also one only read on demand or for summaries (no cursor row): its
    // authorization can fail too, and saying nothing about it would read as "fine".
    const connections = !alone ? [] : (await tx.query<{ id: string }>(
      `SELECT id FROM gmail_connections WHERE space_id=$1 AND owner_user_id=$2 ORDER BY created_at,id LIMIT $3`, [spaceId, person, limits.mailboxes + 1])).rows.map((row) => row.id);
    if (connections.length > limits.mailboxes) { connections.length = limits.mailboxes; truncated.push("mailboxes"); }
    const rows = connections.length ? await gmailMailboxHealthRows(tx, "c.id=ANY($1::varchar[])", [connections]) : [];
    const statusOf = new Map(rows.map((row) => [row.gmail_connection_id, gmailMailboxStatus(config, row)]));
    // The connection's own state for each listed mailbox. It is what a mailbox nothing checks for new mail is judged by:
    // one only read on demand (no cursor row) and one monitored once whose rules all ended or paused (mode `off`) alike.
    const connectionOf = new Map((connections.length ? (await tx.query<UnmonitoredRow>(
      `SELECT c.id,c.mailbox_email,c.status,
              (SELECT count(*)::int FROM gmail_monitor_rules r WHERE r.gmail_connection_id=c.id AND r.status='active') AS active_monitors,
              (SELECT count(*)::int FROM gmail_monitor_rules r WHERE r.gmail_connection_id=c.id AND r.status='paused') AS paused_monitors,
              (SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND d.kind='application' AND d.status='active') AS active_application_updates,
              (SELECT count(*)::int FROM gmail_digests d WHERE d.gmail_connection_id=c.id AND ${GMAIL_REAUTH_ENDED_SQL}) AS reauth_ended,
              (SELECT f.code FROM gmail_connection_faults f WHERE f.gmail_connection_id=c.id AND f.resolved_at IS NULL
                  AND f.fault_class IN ('configuration_unavailable','transient')
                ORDER BY (f.fault_class='configuration_unavailable') DESC,f.last_at DESC,f.id LIMIT 1) AS open_fault_code
         FROM gmail_connections c WHERE c.id=ANY($1::varchar[])`,
      [connections])).rows : []).map((row) => [row.id, row]));
    // In a Project only its own rules: another Project of the person is not this conversation's subject. Where others
    // read, only rules whose results are shared with the Project: a private one is not named there (as the Project's list),
    // and only a shared card replaces one there, so a private card is neither hinted at nor hides a shared rule's end.
    const digests = (await tx.query<DigestRow & { mailbox_email: string; connection_status: string; project_name: string; processing: boolean; owed: boolean; replaced: boolean }>(
      `SELECT d.*,c.mailbox_email,c.status AS connection_status,p.name AS project_name,
              EXISTS (SELECT 1 FROM gmail_digest_deliveries dl WHERE dl.digest_id=d.id AND dl.status='running') AS processing,
              ${alone ? GMAIL_REAUTH_ENDED_SQL : GMAIL_REAUTH_ENDED_SHARED_SQL} AS owed,
              (d.status='ended' AND ${gmailDigestReplacedSql(alone ? "owner" : "shared")}) AS replaced
         FROM gmail_digests d JOIN gmail_connections c ON c.id=d.gmail_connection_id JOIN projects p ON p.id=d.project_id
        WHERE d.space_id=$1 AND d.owner_user_id=$2 AND ($3::varchar IS NULL OR d.project_id=$3) AND d.kind='application'
          AND ${projectReadAccessSql("d.space_id", "d.project_id", "$2")}
          AND ($4::boolean OR d.notice_session_id IS NOT NULL)
          AND (d.status<>'ended' OR d.ended_at>now()-make_interval(days=>$5))
        ORDER BY (d.status='ended'),d.created_at DESC,d.id LIMIT $6`,
      [spaceId, person, turn?.projectId ?? null, alone, GMAIL_ENDED_VISIBLE_DAYS, limits.applicationUpdates + 1])).rows;
    if (digests.length > limits.applicationUpdates) { digests.length = limits.applicationUpdates; truncated.push("application_updates"); }
    // How new mail reaches each rule is its mailbox's health, also where the mailboxes themselves are not listed.
    const unread = [...new Set(digests.map((row) => row.gmail_connection_id))].filter((id) => !statusOf.has(id));
    if (unread.length) for (const row of await gmailMailboxHealthRows(tx, "c.id=ANY($1::varchar[])", [unread])) statusOf.set(row.gmail_connection_id, gmailMailboxStatus(config, row));
    const updates: UpdateStatus[] = [];
    for (const row of digests) {
      const live = row.grant_id !== null && await gmailDigestConsentLive(tx, { spaceId, ownerUserId: person, grantId: row.grant_id });
      const status = gmailDigestStatus(row, live, row.connection_status);
      const ended = status.status === "ended";
      const cause: GmailEndedCause | undefined = !ended ? undefined : row.owed ? "authorization_lost" : row.replaced ? "replaced" : "stopped";
      const monitoring = ended ? null : sharedGmailMonitoring(statusOf.get(row.gmail_connection_id) ?? null, row);
      updates.push({
        digest_id: row.id, status: status.status, results_to: row.notice_session_id ? "shared" : "private", monitoring,
        ...(cause ? { ended_cause: cause } : {}),
        processing: !ended && row.processing, last_completed_at: iso(row.last_delivered_at), failure_count: row.failure_count,
        // Why it ended is the rule's own record: after a reconnect the consent view alone would only say "ended".
        last_error_code: cause === "authorization_lost" ? "gmail_reauth_required" : status.last_error_code, retry_at: status.retry_at,
        ...(alone ? {
          waiting_messages: (await gmailApplicationMailCounts(tx, row.id)).pending, mailbox_email: row.mailbox_email,
          ...(!ended && applicationCatchUpStatus(row) ? { catch_up: applicationCatchUpStatus(row) } : {}),
          ...(turn || await canReadProject(tx, spaceId, row.project_id, person) ? { project_name: row.project_name } : {}),
        } : {}),
        explanation: cause ? explainEndedRule(cause, row.connection_status === "active", row.notice_session_id !== null) : explainSharedMonitoring(monitoring, status),
      });
    }
    const others: UpdateStatus[] = [];
    // The Projects whose shared rules are listed: the turn's own; for the person's Space-wide view (no Project), every
    // Project they read now — each read through that Project's own read rule, so leaving one removes its rules at once.
    // A private non-Project Run lists none (its audience is the person's own work).
    const scopes: { projectId: string; name: string | null }[] = turn ? [{ projectId: turn.projectId, name: null }]
      : typeof subject !== "string" && !subject.projectId ? (await tx.query<{ id: string; name: string }>(
        `SELECT p.id,p.name FROM projects p WHERE p.space_id=$1 AND p.deleted_at IS NULL AND ${projectReadAccessSql("p.space_id", "p.id", "$2")}
          AND EXISTS (SELECT 1 FROM gmail_digests d WHERE d.space_id=p.space_id AND d.project_id=p.id AND d.kind='application')
          ORDER BY p.id LIMIT $3`, [spaceId, person, GMAIL_SCOPE_PROJECTS + 1])).rows.map((row) => ({ projectId: row.id, name: row.name })) : [];
    // More Projects than one read covers: said, never silently left out.
    if (scopes.length > GMAIL_SCOPE_PROJECTS) { scopes.length = GMAIL_SCOPE_PROJECTS; truncated.push("project_automations"); }
    // The person's own rules are above; the Project's rules on their mailbox are listed once, there.
    const listed = new Set(updates.map((rule) => rule.digest_id));
    let cut = false;
    for (const scopeOf of scopes) {
      const roomLeft = limits.projectAutomations - others.length;
      if (roomLeft <= 0) { cut = true; break; }
      const scope = { spaceId, userId: person, projectId: scopeOf.projectId, excludeOwnerUserId: person };
      const named = scopeOf.name !== null ? { project_name: scopeOf.name.slice(0, 512) } : {};
      // Live ones first; shared automations that stopped stay visible as ended, so "none" is never said of one that
      // needs its owner. Together they keep to one bound.
      const live = (await listProjectApplicationAutomations(tx, config, { ...scope, agentId, limit: roomLeft + 1 }) ?? []).filter((row) => !listed.has(row.digest_id));
      const room = Math.max(0, roomLeft - live.length);
      const ended = (await listProjectEndedApplicationAutomations(tx, { ...scope, limit: room + 1 }) ?? []).filter((row) => !listed.has(row.digest_id));
      if (live.length > roomLeft || ended.length > room) cut = true;
      for (const row of live.slice(0, roomLeft)) {
        listed.add(row.digest_id);
        others.push({
          digest_id: row.digest_id, owner_name: row.owner_name, status: row.status, results_to: "shared", monitoring: row.monitoring, ...named,
          processing: row.last_run?.status === "running", last_completed_at: row.last_delivered_at, failure_count: row.failure_count,
          last_error_code: row.last_error_code, retry_at: row.retry_at, explanation: explainSharedMonitoring(row.monitoring, row),
        });
      }
      for (const row of ended.slice(0, room)) {
        listed.add(row.digest_id);
        const cause: GmailEndedCause = row.action === "stopped" ? "stopped" : "authorization_lost";
        // No time, count or round: that it ended, whose it was, why, and what its owner has to do.
        others.push({ digest_id: row.digest_id, owner_name: row.owner_name, status: "ended", ended_cause: cause, results_to: "shared", monitoring: null, ...named,
          processing: false, last_completed_at: null, failure_count: 0, last_error_code: row.reason, retry_at: null,
          explanation: row.ownership === "project"
            ? row.reason === "gmail_mailbox_forgotten"
              ? "This Project rule ended when its mailbox's owner removed the mailbox from Rainver; its results stay with the Project and nothing restarts it. A Project editor can set up a new rule on another offered mailbox."
              : "This Project rule was stopped by a Project editor; its results stay with the Project and nothing restarts it. A Project editor can set up a new rule."
            : explainEndedRule(cause, row.action === "owner_new_card", true) });
      }
    }
    if (cut && !truncated.includes("project_automations")) truncated.push("project_automations");
    // The fault history is the owner's: only where nobody else reads.
    const faults = alone ? await listGmailConnectionFaults(tx, connections, 5) : new Map<string, GmailConnectionFault[]>();
    const mailboxes = !alone ? undefined : connections.flatMap((id): (MailboxEntry & { connection_id: string })[] => {
      const health = rows.find((row) => row.gmail_connection_id === id);
      const connection = connectionOf.get(id);
      // Monitored once, but nothing is checked now: no push, check or interval is claimed, while the connection's state,
      // its open faults and its last check (history) still say what is true and what the owner can do.
      if (health && statusOf.get(id)!.mode === "off") {
        return connection ? [{ ...unmonitoredMailbox(connection, { last_success_at: iso(health.last_success_at), last_attempt_at: iso(health.last_attempt_at) }),
          connection_id: id, faults: faults.get(id) ?? [] }] : [];
      }
      if (health) {
        const { connection_id, state: _state, ...status } = statusOf.get(id)!;
        const own = faults.get(id) ?? [];
        // Checks can go on with an access token Google issued earlier while it refuses this instance's own OAuth client
        // (or the key is gone): the open fault says so, and the check status alone must not read as fine.
        const operator = status.last_error_code !== null && GMAIL_OPERATOR_CODES.has(status.last_error_code) ? null : openOperatorFault(own);
        return [{ ...status, connection_id, monitored: true, mailbox_email: health.mailbox_email, active_monitors: health.active_monitors, paused_monitors: health.paused_monitors,
          active_application_updates: health.active_application_updates,
          explanation: (explainGmailMailbox({ connection_id, state: health.state, ...status })
            + (operator ? ` An open fault says ${OPERATOR_REASON[operator.code] ?? "this Rainver instance cannot use the mailbox's authorization"} (${operator.code}): checks work only while access Google issued earlier lasts. Only the person who runs the instance can fix it; reconnecting does not help.` : "")).slice(0, 1200),
          faults: own }];
      }
      return connection ? [{ ...unmonitoredMailbox(connection), connection_id: id, faults: faults.get(id) ?? [] }] : [];
    });
    return { alone, project: turn !== null, mailboxes, updates, others, truncated, faults: [...faults.values()].some((list) => list.length > 0) };
  });
}

export async function gmailMonitoringStatus(db: Queryable, config: ServerConfig, runId: string, spaceId: string) {
  const state = await readGmailMonitoringState(db, config, runId, spaceId, GMAIL_STATUS_LIMITS);
  if (!state) return { modelResult: { ok: false as const, error: "gmail_monitoring_own_turn_required" as const, message: OWN_TURN }, summary: { tool_name: TOOL, ok: false, error: "gmail_monitoring_own_turn_required" as const } };
  const mailboxes = state.mailboxes?.map(({ connection_id: _id, ...entry }) => entry);
  const modelResult: GmailMonitoringStatusResult = {
    ok: true, checked_at: new Date().toISOString(), ...(mailboxes ? { mailboxes } : {}), application_updates: state.updates,
    project_automations: state.others, truncated: state.truncated,
    next_step: nextStep({ alone: state.alone, project: state.project, mailboxes: mailboxes?.length ?? 0, unmonitored: mailboxes?.some((box) => !box.monitored) ?? false,
      updates: state.updates.length, others: state.others.length, faults: state.faults, truncated: state.truncated.length > 0 }),
  };
  // Run evidence stays content-free: what was found is in the answer alone. Where others read, the turn offers its
  // person their own details in place (`owner_view`), on a panel only they see.
  return { modelResult, summary: { tool_name: TOOL, ok: true, ...(state.alone ? {} : { owner_view: true as const }) } };
}

/** Why an ended rule ended, as the owner and the Project's readers may know it. */
export type GmailEndedCause = "authorization_lost" | "stopped" | "replaced";

/** The sentence for an ended rule, in words anyone who may see the rule may read. */
export function explainEndedRule(cause: GmailEndedCause, mailboxConnected: boolean, shared = false): string {
  if (cause === "replaced") return "Ended and replaced by a newer automation for this Project, which is listed on its own. Nothing is owed for this one.";
  if (cause === "stopped") return "Ended, and nothing is owed: its owner stopped it, disconnected the mailbox, turned Agent reads off or withdrew the permission (also after an earlier Google refusal), or no longer has access to this Project. Nothing restarts it by itself; it starts again only when set up as a new automation.";
  if (!mailboxConnected) return shared
    ? "Ended: Google no longer accepts the mailbox. Nothing is updated from it until its owner reconnects it and confirms a new card; reconnecting alone restarts nothing, and nobody else can set it up again."
    : "Ended: Google no longer accepts the mailbox. Nothing is updated from it until its owner reconnects it and confirms a new card.";
  return shared
    ? "Ended when Google refused the earlier connection of the mailbox. The mailbox is connected again, which does not restart it: only its owner sets it up again, on their own card in this Project's conversation. Someone who edits this Project may instead set up a new Project rule on a mailbox offered to it."
    : "Ended when Google refused the earlier connection of the mailbox. The mailbox is connected again, but that does not restart it: its owner confirms a new card in this Project's conversation.";
}

interface UnmonitoredRow {
  id: string; mailbox_email: string; status: string; active_monitors: number; paused_monitors: number; active_application_updates: number;
  reauth_ended: number; open_fault_code: string | null;
}

/** The open fault only this instance's operator can clear (`next_step` `operator`), if the mailbox has one. */
export function openOperatorFault(faults: readonly GmailConnectionFault[]): GmailConnectionFault | null {
  return faults.find((fault) => fault.resolved_at === null && fault.next_step === "operator") ?? null;
}

/**
 * A connection nothing checks for new mail now — read only on demand or for summaries, or monitored once and its rules
 * since ended or paused (`history` is then its last check): no push, next check or interval is claimed. What it says is
 * the connection's own state, first a refusal or a disconnect, then an open operator or temporary fault, and only then
 * that nothing is monitored; paused monitors are named as paused, not as a fault.
 */
function unmonitoredMailbox(row: UnmonitoredRow, history?: { last_success_at: string | null; last_attempt_at: string | null }): Omit<MailboxEntry, "faults"> {
  const code = row.status === "reauth_required" ? "gmail_reauth_required" : row.status !== "active" ? "gmail_connection_inactive"
    : row.open_fault_code && /^gmail_[a-z_]{1,58}$/.test(row.open_fault_code) ? row.open_fault_code : null;
  const owed = row.reauth_ended;
  const newCard = owed > 0 ? ` ${owed === 1 ? "An automatic application update" : `${owed} automatic application updates`} ended with the earlier authorization and ${owed === 1 ? "is" : "are"} not restarted by reconnecting alone: the owner sets each up again on their own card (schedule.update with its id in its Project's conversation).` : "";
  const paused = row.paused_monitors > 0
    ? ` ${row.paused_monitors === 1 ? "A new-mail monitor is" : `${row.paused_monitors} new-mail monitors are`} paused by the owner: ${row.paused_monitors === 1 ? "it checks" : "they check"} nothing until resumed under Connectors → Gmail${code === "gmail_reauth_required" || code === "gmail_connection_inactive" ? ", after reconnecting" : ""}.` : "";
  const was = history ? ` It was monitored before${history.last_success_at ? `; its last successful check was ${history.last_success_at}` : ""}.` : "";
  const explanation = (code === "gmail_reauth_required"
    ? `Not monitored for new mail, so there are no checks to report. Google no longer accepts this mailbox's connection: on-demand reads and scheduled summaries from it stop until the owner reconnects it under Connectors → Gmail.${newCard}`
    : code === "gmail_connection_inactive"
      ? `Disconnected by its owner: nothing is read or monitored on it. Reconnecting under Connectors → Gmail restores on-demand reads; nothing that ended restarts by itself.${newCard}`
      : code !== null && GMAIL_OPERATOR_CODES.has(code)
        ? `Not monitored for new mail. ${OPERATOR_REASON[code] ?? "This Rainver instance cannot use the mailbox's authorization"}. Only the person who runs the instance can fix it; reconnecting does not help until then, and reads resume by themselves afterwards.${newCard}`
        : code !== null
          ? `Not monitored for new mail. Its latest use failed for a temporary reason (${code}); the next on-demand read or summary retries by itself, and the owner has nothing to do.${newCard}`
          : row.paused_monitors > 0
            ? `Monitoring is paused: nothing checks it for new mail now, so it is neither real-time nor scheduled. The connection itself works. That is not a fault.${newCard}`
            : `Connected and used for on-demand reads or summaries only: nothing checks it for new mail, so it is neither real-time nor scheduled. That is not a fault.${newCard}`)
    + paused + was;
  return {
    monitored: false, mode: "off", push: null, last_push_at: null, push_expires_at: null,
    last_success_at: history?.last_success_at ?? null, last_attempt_at: history?.last_attempt_at ?? null, next_check_at: null,
    check_interval_seconds: null, quota_paced: false, cooling_down: false, failure_count: 0, recovery_partial: false, last_error_code: code, push_error_code: null,
    application_updates_need_new_card: owed, mailbox_email: row.mailbox_email, active_monitors: row.active_monitors, paused_monitors: row.paused_monitors,
    active_application_updates: row.active_application_updates, explanation: explanation.slice(0, 1200),
  };
}

function nextStep(found: { alone: boolean; project: boolean; mailboxes: number; unmonitored: boolean; updates: number; others: number; faults: boolean; truncated: boolean }): string {
  const parts = ["Answer from each explanation, with its times. Call it real-time only where the mode is realtime; starting, scheduled, catching_up and delayed are not. Name a check interval only where check_interval_seconds is a number; null means none can be promised now.","Mailbox checks and application updates are separate: one can work while the other is paused, stuck or ended, so report each."];
  if (found.project) parts.push("For shared new mail and daily checks call project.resource_grant.list with {}. Only a current matching pending request awaits approval. A missing personal mailbox or rule says nothing about shared Gmail. Use one shared application rule with fallback_check, never a personal reminder for this work.");
  if (found.alone && !found.mailboxes && !found.project) parts.push("This person has no Gmail mailbox connected in this Space.");
  if (found.unmonitored) parts.push("A mailbox with monitored false is not checked for new mail now (read only on demand or for summaries, or its monitoring ended or is paused): never call it monitored, real-time or scheduled, and its last_success_at is history. Its last_error_code and faults still say whether its authorization works and what its owner or the operator has to do.");
  if (!found.alone) parts.push("Others read this conversation, so this covers this Project's application updates whose results are shared with it, without mailbox address, message counts or mailbox times. The person's own mailboxes, new-mail monitors, private application updates and those details are shown to them alone in an owner-only status panel under your reply in this conversation, where they can also pause, resume or delete their monitors; you do not see it. Mention the panel only for personal monitoring questions. Never guess what it shows.");
  if (!found.updates && !found.others && found.project) parts.push("No application updates are visible here. Another member's private automation is not shown. For a new rule on an offered mailbox check scope and use source.gmail.application_updates.project_create.");
  if (found.others) parts.push("A Project rule listed here is changed (timing, pause, resume, run) with schedule.* by those who may manage this Project's rules (no card). Another member's own rule, live or ended, is changed and set up again only by that member: say so instead of trying.");
  if (found.updates) parts.push("To change missed-mail checks to any time rule, use schedule.update (in place when live; for the person's own ended authorization_lost rule it drafts their card) or source.gmail.application_updates.propose with fallback_check. Never pause it for that; a paused rule stays paused.");
  if (found.updates || found.others) parts.push("ended_cause: authorization_lost needs its owner to reconnect first if the mailbox is stopped, then the owner's own new card (schedule.update with its id in the owner's turn); reconnecting alone restarts nothing and nobody else can set it up again; stopped and replaced owe nothing.");
  if (found.faults) parts.push("faults is the mailbox's own history, kept after it recovered: name each with its time, what it stopped, how it ended (automatic = a later attempt succeeded by itself; reconnected = the owner signed in again) and its next_step. A fault without an entry was not observed: do not guess an older cause.");
  if (found.truncated) parts.push("truncated names sections with more entries than this answer lists: say that more exist, and use monitoring.status.list with categories gmail_mailbox or gmail_application_update to page through them.");
  parts.push("last_completed_at is the last finished processing round, not proof that an application changed. Checking this read no mail and needs no Gmail permission. For a stopped mailbox or a rule paused for a reason, its owner reconnects under Connectors → Gmail or confirms a new card. For any other monitoring, schedule or automatic follow-up (Project monitoring, Automations, Sources, reminders), call monitoring.status.list.");
  return parts.join(" ").slice(0, 2000);
}

/**
 * The person of a private turn outside any Project: their own `manual` turn, in their own conversation outside any
 * Project that only they read (`ownerAloneOutsideProject`). A Project conversation `ownerTurn` refused (Project access
 * withdrawn, the conversation ended) or a Room however few read it is never answered as private: null.
 */
async function privateTurnOwner(tx: Queryable, runId: string, spaceId: string): Promise<string | null> {
  const run = (await tx.query<Parameters<typeof ownerAloneOutsideProject>[1]>(
    `SELECT id,space_id,agent_id,project_id,visibility,owner_user_id,session_id,trigger_origin,delegation_id,instructed_by_agent_id,instructed_by_user_id,parent_run_id
       FROM runs WHERE id=$1 AND space_id=$2 AND project_id IS NULL`, [runId, spaceId])).rows[0];
  if (!run?.instructed_by_user_id) return null;
  try { await lockActivePerson(tx, spaceId, run.instructed_by_user_id); } catch { return null; }
  return await ownerAloneOutsideProject(tx, run) ? run.instructed_by_user_id : null;
}

export function registerGmailMonitoringStatusTool(executors: Map<SystemActionId, SystemActionExecutor>, config: ServerConfig, run: RunRecord): void {
  executors.set(TOOL as SystemActionId, async () => gmailMonitoringStatus(getDbPool(config.databaseUrl!), config, run.id, run.space_id));
}
