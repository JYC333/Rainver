import { projectRuleWorkSubject } from "./gmailProjectRuleAuthority.js";
/**
 * Gmail V2 background sync: one persisted `history.list` cursor per
 * connection drives both push wake-ups and scheduled checks, so they cannot
 * disagree about what is new. Every sync is:
 *
 * 1. **Claim** (short transaction; lock order person → owner mutex →
 *    connection `FOR SHARE` → sync row `FOR UPDATE`): only an active owner's
 *    active connection that needs new mail (`gmailSyncWantedSql`) gets a lease
 *    (`lease_id`, 3 min). A live lease means another sync runs: this one ends
 *    (`busy`), and the pending request stays for the next. The claim consumes
 *    `sync_requested_at`; a push arriving later sets it again.
 * 2. **Fetch** outside every transaction, through a Sources broker built from
 *    `gmailSyncRequestPolicy` (exact URL per hop, no redirects, ≤ 50 sends,
 *    the account/owner quota plus a sync-only quota so syncs cannot starve the
 *    owner's own reads). Each send first rechecks person, connection,
 *    generation and the lease. Header-only metadata of each new message is
 *    matched against the claimed monitors in memory and then dropped.
 * 3. **Settle** (short transaction, same lock order): only while the lease and
 *    the connection generation are unchanged. Matches are inserted into the
 *    dedup ledger (`ON CONFLICT DO NOTHING`), and only newly inserted ones
 *    count, update the monitor and raise the owner's private Inbox pointer —
 *    all with the cursor in the same transaction. The cursor only moves
 *    forward (numeric compare), so a duplicate, late or out-of-order wake-up
 *    re-reads at most an overlap the ledger already holds.
 *
 * Cursor states: `baseline` (first enable or re-enable) takes the current
 * position from `users.getProfile` and scans only mail received since the
 * monitor was accepted (`after:`), so an inbox's old mail is never "new".
 * Google answering 404 for the cursor moves to `recovering`: the position is
 * read again first, then a bounded `after:` scan from the last success (≤ 7
 * days, ≤ one page); what does not fit is reported as `recovery_partial`.
 * A scan the quota, the message bound or the time budget stops part-way is not
 * finished: the position and the ids of its page still to read are persisted
 * (`scan_history_id`, `scan_message_ids`), the cursor stays, and follow-ups
 * read exactly the rest — nothing is listed twice, skipped or added to the
 * bound. An application rule's own recovery scan keeps its rest the same way on
 * the rule, and then takes turns with the mailbox's ordinary checks.
 * A sync that hits its message bound stops at the last fully processed
 * history record and asks for a follow-up sync instead of skipping mail; a
 * bound inside one record persists that record's progress (sorted ids) beside
 * the unchanged cursor, which passes the record only once it is all checked.
 * Settlement and the cursor guard compare each monitor's id + exact
 * `active_since` with the claim, so a pause and resume during the sync neither
 * reminds from the old batch nor skips what the new version has not checked.
 *
 * Too little quota for any progress, or a wait Google asked for (by whichever
 * request of the account), puts the sync off before its first send: the floor
 * below holds until then, the request mark stays, and no failure is counted.
 * The same goes for a quota another reader used up meanwhile; whatever was read
 * before that is settled.
 *
 * A failure keeps the cursor and sets the durable retry floor
 * (`retry_not_before`: backoff, or the quota / Google retry time) that every
 * wake-up honours (`gmailSyncRequests.ts`); a failure of a sync a reconnect
 * superseded (new generation) only drops its lease. The `users.watch` renewal
 * runs after the increment is committed, with its own deadline, and records
 * its own outcome and retry time (Google's Retry-After kept, its timeout
 * `gmail_watch_timeout`); only lost authority in it fails the sync, and only a
 * wait Google asked for, which its answer put on the whole account, also holds
 * the next increment.
 * Reauth / disconnect / lost membership pause the connection's sync with the
 * cursor kept; a reconnect of the same account resumes from it (or recovers).
 */
import { catchUpRunKey } from "./gmailApplicationCatchUp.js";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "../../../config.js";
import type { Pool } from "../../../db/pool.js";
import type { TransactionRunner } from "../../../db/tx.js";
import { lockActivePerson } from "../../access/activePerson.js";
import { OperationalAlertService } from "../../notifications/operationalAlerts.js";
import type { Queryable } from "../../routeUtils/common.js";
import { createSourceRequestBroker, SourceRequestError, type SourceRequestBroker } from "../sourceRequestBroker.js";
import { admitSourceRequestGroups, coolDownSourceRequests } from "../sourceRequestQuota.js";
import type { OutboundGuard } from "../outboundUrlSafety.js";
import { GMAIL_AGENT_EXCLUDED_LABELS } from "./gmailAgentReadContract.js";
import { type GmailConnectionRow } from "./gmailConnections.js";
import { lockGmailOwner } from "./gmailOwnerLock.js";
import { GMAIL_ACCOUNT_QUOTA, GMAIL_OWNER_QUOTA, gmailQuotaGroups } from "./gmailQuota.js";
import { gmailPageRunner, gmailPageScope, withGmailReadTransaction, type GmailPageScope } from "./gmailReadDeadline.js";
import { GmailReadError } from "./gmailReadErrors.js";
import { GmailTokenError, resolveGmailAccessToken } from "./gmailTokenRefresh.js";
import { recordGmailConnectionFault, resolveSelfHealedGmailFaults } from "./gmailConnectionFaults.js";
import { gmailId, headerValue } from "./gmailMessageText.js";
import { gmailMonitorMatches, parseGmailMonitorCriteria } from "./gmailMonitorCriteria.js";
import {
  createGmailSyncBudget, GMAIL_SYNC_LIMITS, gmailCatchUpListUrl, gmailHistoryUrl, gmailMessageMetadataUrl, gmailProfileUrl, gmailRecoveryListUrl,
  gmailSyncRequestPolicy, historyIdGreater, isHistoryId,
} from "./gmailSyncContract.js";
import {
  GMAIL_SYNC_QUOTA, gmailCheckIntervalMs, gmailIdleIntervalMs, gmailMessageAllowance, gmailNextCheck, gmailPushState, gmailSyncAllowance, gmailSyncPeersSql,
  gmailSyncBackoffMs, gmailSyncDeferral, gmailSyncQuotaKey, gmailWatchDue, type GmailPushEvidence, type GmailQuotaHold,
} from "./gmailSyncPace.js";
import { gmailSyncPollWantedSql } from "./gmailSyncRequests.js";
import { startGmailWatch } from "./gmailWatch.js";
import type { GmailMonitorCriteria } from "@rainver/protocol";
import { arrayValue, objectValue } from "../../routeUtils/values.js";

let guardOverride: OutboundGuard | undefined;
/** Tests inject a DNS-stubbed guard; production uses the strict instance guard. */
export function __setGmailSyncGuardForTests(guard: OutboundGuard | null): void { guardOverride = guard ?? undefined; }

export class GmailSyncError extends Error {
  constructor(readonly code: string, readonly retryAt?: string) {
    super(code);
    this.name = "GmailSyncError";
  }
}

export type GmailSyncOutcome =
  | { status: "synced"; newMatches: number; more: boolean; applicationRecoveryCompleted?: true }
  | { status: "busy" | "idle" | "inactive" | "gone" | "superseded" | "waiting" }
  | { status: "failed"; code: string };

interface SyncRow extends GmailPushEvidence {
  gmail_connection_id: string;
  space_id: string;
  owner_user_id: string;
  history_id: string | null;
  state: "baseline" | "ok" | "recovering";
  recovery_after: string | Date | null;
  recovery_partial: boolean;
  lease_id: string | null;
  lease_until: string | Date | null;
  last_success_at: string | Date | null;
  sync_requested_at: string | Date | null;
  sync_requested_by: string | null;
  failure_count: number;
  record_history_id: string | null;
  record_offset: number;
  retry_not_before: string | Date | null;
  quota_hold: GmailQuotaHold | null;
  last_attempt_at: string | Date | null;
  last_push_published_at: string | Date | null;
  scan_history_id: string | null;
  scan_message_ids: unknown;
  watch_retry_at: string | Date | null;
  watch_failure_count: number;
  now: string;
}

/**
 * A monitor as this sync saw it. `version` is `active_since` exactly as the
 * database holds it: a pause and resume while the sync runs gives the same id
 * a new version, and the old batch neither reminds for it nor moves the cursor.
 */
interface ClaimedRule { id: string; version: string; criteria: GmailMonitorCriteria; activeSinceMs: number }
/**
 * An active application-update automation (ADR 0034) as this sync saw it: it records every new inbox
 * message received since `covered_until` (its `version`, which a resume or a new card moves), with no
 * criteria — the Agent judges each message's meaning later.
 */
interface ClaimedAutomation { id: string; version: string; activeSinceMs: number; sentFromMs: number | null }
interface Claim {
  leaseId: string;
  connectionId: string;
  spaceId: string;
  ownerUserId: string;
  generation: number;
  googleSubject: string;
  state: SyncRow["state"];
  historyId: string | null;
  recoveryAfterMs: number | null;
  lastSuccessMs: number | null;
  /** In-record progress the previous sync left: messages of this record (sorted ids) already checked. */
  record: { historyId: string; offset: number } | null;
  /** The rest of an unfinished dated scan: the mailbox position read before it, and the message ids still to read. */
  scan: { historyId: string; messageIds: string[] } | null;
  /** The request mark this claim consumed; a failed sync puts it back. */
  consumedRequestAt: string | null;
  /** What this sync runs for: a Gmail push, a rule's own request, or the mailbox's regular poll (`scheduled`). */
  foundBy: "push" | "event" | "scheduled";
  renewWatch: boolean;
  /** How many messages this sync may read: the per-sync bound, or what the minute's quota still allows. */
  messageLimit: number;
  nowMs: number;
  rules: ClaimedRule[];
  automations: ClaimedAutomation[];
  /** `catchUp`: the rule's daily catch-up check (`gmailApplicationCatchUp.ts`), listing several pages and skipping recorded mail. */
  applicationRecovery: { automation: ClaimedAutomation; afterMs: number; messageIds: string[] | null; catchUp: boolean } | null;
  /** An unfinished application recovery waits while this sync is the mailbox's own check. */
  recoveryWaiting: boolean;
}

/** Codes that mean this sync lost its authority (not Google load): never swallowed by the watch step. */
const AUTHORITY_CODES: ReadonlySet<string> = new Set(["gmail_authority_revoked", "gmail_connection_changed", "gmail_sync_superseded", "gmail_reauth_required", "gmail_not_configured",
  "gmail_credential_unreadable", "gmail_oauth_client_rejected"]);
const backoffMs = gmailSyncBackoffMs;

const ms = (value: string | Date | null) => value === null ? null : new Date(value).getTime();
const iso = (value: number) => new Date(value).toISOString();
const isoOrNull = (value: number | null) => value === null ? null : iso(value);
/** The stored rest of a scan; only well-formed ids are ever read. */
const storedIds = (value: unknown): string[] | null => Array.isArray(value) ? value.map(gmailId).filter((id): id is string => id !== null) : null;
/** This account's own quota ran out before a send (another sync or the owner's reads used it meanwhile): nothing was sent. */
const quotaEnded = (error: unknown) => error instanceof GmailSyncError && error.code === "gmail_quota_exhausted";

/** Person → owner mutex → connection → sync row: the one order every Gmail monitor writer uses. */
async function lockSync(db: Queryable, connectionId: string, mode: "UPDATE" | "SHARE"): Promise<{ row: SyncRow; connection: GmailConnectionRow | null; personActive: boolean } | null> {
  const pre = (await db.query<{ space_id: string; owner_user_id: string }>(
    `SELECT space_id,owner_user_id FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1`, [connectionId])).rows[0];
  if (!pre) return null;
  let personActive = true;
  try { await lockActivePerson(db, pre.space_id, pre.owner_user_id); } catch { personActive = false; }
  await lockGmailOwner(db, { spaceId: pre.space_id, userId: pre.owner_user_id });
  const connection = (await db.query<GmailConnectionRow>(
    `SELECT * FROM gmail_connections WHERE id=$1 AND space_id=$2 AND owner_user_id=$3 FOR SHARE`,
    [connectionId, pre.space_id, pre.owner_user_id])).rows[0] ?? null;
  const row = (await db.query<SyncRow>(
    `SELECT *,clock_timestamp()::text AS now FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1 FOR ${mode}`, [connectionId])).rows[0];
  if (!row) return null;
  return { row, connection, personActive };
}

/** The next scheduled check, and the floor the day's or minute's quota or Google's own wait puts under every wake-up (`gmailSyncPace.ts`). */
async function nextCheck(config: ServerConfig, db: Queryable, current: Pick<Claim, "googleSubject" | "ownerUserId" | "connectionId">, input: { evidence: GmailPushEvidence; more: boolean; nowMs: number }) {
  const { n: peers, poll } = (await db.query<{ n: number; poll: boolean }>(`SELECT ${gmailSyncPeersSql("$1")} AS n,${gmailSyncPollWantedSql("$2")} AS poll`,
    [current.googleSubject, current.connectionId])).rows[0] ?? { n: 1, poll: true };
  const push = gmailPushState(config.gmailPush !== null, input.evidence, input.nowMs);
  // Only daily checks want this mailbox: no frequent check, only what keeps its push working (pushes and daily checks wake it).
  return gmailNextCheck({
    intervalMs: poll ? gmailCheckIntervalMs(push === "confirmed", peers) : gmailIdleIntervalMs(push), peers: Math.max(1, peers),
    allowance: await gmailSyncAllowance(db, current, input.nowMs), more: input.more, nowMs: input.nowMs,
  });
}

/** The rules of one mailbox the work decision admits now (ADR 0040), each as itself: a refused one never holds up the rest. */
async function admittedRules<T extends { id: string }>(db: Queryable, spaceId: string, category: "gmail_monitor" | "gmail_application_update", items: T[]): Promise<T[]> {
  const { workCapabilityRefusal } = await import("../../access/workSubjects.js");
  const out: T[] = [];
  for (const item of items) if (!await workCapabilityRefusal(db, category, spaceId, item.id, "execute", null, projectRuleWorkSubject)) out.push(item);
  return out;
}

async function claim(config: ServerConfig, db: Queryable, connectionId: string): Promise<Claim | Exclude<GmailSyncOutcome, { status: "synced" | "failed" }>> {
  const locked = await lockSync(db, connectionId, "UPDATE");
  if (!locked) return { status: "gone" };
  const { row, connection, personActive } = locked;
  const nowMs = ms(row.now)!;
  const leaseUntil = ms(row.lease_until);
  if (leaseUntil !== null && leaseUntil > nowMs) return { status: "busy" };
  // The durable retry floor holds for every wake-up (push, monitor change, schedule); the request mark stays.
  const retryFloor = ms(row.retry_not_before);
  if (retryFloor !== null && retryFloor > nowMs) return { status: "waiting" };
  const park = async (code: string | null, status: "idle" | "inactive") => {
    // The lease it clears may be a crashed sync's: its runs end here, unanswered, not at a claim that may never come.
    await closeLostSyncRuns(db, { spaceId: row.space_id, connectionId, keepLeaseId: null });
    await db.query(
      `UPDATE gmail_mailbox_sync_states SET lease_id=NULL,lease_until=NULL,sync_requested_at=NULL,last_error_code=$2,
              next_poll_at=$3,updated_at=$4 WHERE gmail_connection_id=$1`,
      [connectionId, code, iso(nowMs + GMAIL_SYNC_LIMITS.maxPollIntervalMs), iso(nowMs)]);
    return { status } as const;
  };
  if (!connection) return { status: "gone" };
  if (!personActive) return park("gmail_authority_revoked", "inactive");
  if (connection.status !== "active") return park(connection.status === "reauth_required" ? "gmail_reauth_required" : "gmail_connection_inactive", "inactive");
  if (!config.gmailOAuth) {
    // This instance's own configuration, not the owner's authorization: kept in the connection's fault history.
    await recordGmailConnectionFault(db, [connectionId], { faultClass: "configuration_unavailable", code: "gmail_not_configured", source: "mailbox_check" });
    return park("gmail_not_configured", "inactive");
  }
  // The work decision as the mailbox itself, then per rule (ADR 0040): a refused rule is left out of this check without
  // holding up the mailbox's other rules; a refused mailbox reads nothing.
  const { workCapabilityRefusal } = await import("../../access/workSubjects.js");
  if (await workCapabilityRefusal(db, "gmail_mailbox", row.space_id, connectionId, "execute")) return park("gmail_authority_revoked", "inactive");
  const admitted = <T extends { id: string }>(category: "gmail_monitor" | "gmail_application_update", items: T[]) => admittedRules(db, row.space_id, category, items);
  const rules = (await admitted("gmail_monitor", (await db.query<{ id: string; criteria: unknown; active_since: string | Date; version: string }>(
    `SELECT id,criteria,active_since,active_since::text AS version FROM gmail_monitor_rules WHERE gmail_connection_id=$1 AND status='active' ORDER BY created_at,id`,
    [connectionId])).rows)).flatMap((rule) => {
    const criteria = parseGmailMonitorCriteria(rule.criteria);
    return criteria ? [{ id: rule.id, version: rule.version, criteria, activeSinceMs: ms(rule.active_since)! }] : [];
  });
  // A rule of an archived or deleted Project reads nothing more; the mailbox's other rules are checked as before.
  const automationRows = await admitted("gmail_application_update", (await db.query<{ id: string; covered_until: string | Date; version: string; sent_from: string | null; mail_recovery_after: string | Date | null; mail_recovery_message_ids: unknown; updated_at: string | Date; catch_up_started_at: string | Date | null }>(
    `SELECT d.id,d.covered_until,d.proposal_id || '/' || d.covered_until::text AS version,d.runtime_binding->>'sent_from' AS sent_from,d.mail_recovery_after,d.mail_recovery_message_ids,d.updated_at,d.catch_up_started_at
       FROM gmail_digests d
       JOIN plugin_data_grants g ON g.id=d.grant_id AND g.status='active' AND g.connection_id=d.gmail_connection_id AND g.connection_generation=$2
      WHERE d.gmail_connection_id=$1 AND d.kind='application' AND d.status='active'
        AND (d.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=d.project_id AND p.space_id=d.space_id AND p.status='active' AND p.deleted_at IS NULL))
      ORDER BY d.created_at,d.id`,
    [connectionId, connection.generation])).rows);
  const automationOf = (row: typeof automationRows[number]): ClaimedAutomation => ({ id: row.id, version: row.version,
    activeSinceMs: ms(row.covered_until)!, sentFromMs: ms(row.sent_from) });
  const automations = automationRows.map(automationOf);
  if (!rules.length && !automations.length) return park(null, "idle");
  const recoveryRow = automationRows.find((row) => row.mail_recovery_after !== null);
  const recoveryIds = storedIds(recoveryRow?.mail_recovery_message_ids);
  // A recovery in parts takes turns with the mailbox's own checks, so neither holds the other up: when the last attempt was
  // one of its parts (which wrote the rule afterwards), this one is an ordinary check.
  // A daily catch-up check first lets the mailbox's own check catch up from its cursor, so the scan finds that mail in the
  // ledger and reads only what the cursor missed.
  const catchUpStarted = ms(recoveryRow?.catch_up_started_at ?? null);
  const catchUpBehind = catchUpStarted !== null && recoveryIds === null && (ms(row.last_success_at) ?? 0) < catchUpStarted;
  const recoveryWaiting = catchUpBehind || (recoveryIds !== null && ms(recoveryRow!.updated_at)! >= (ms(row.last_attempt_at) ?? 0));
  const recovery = recoveryWaiting ? undefined : recoveryRow;
  const scanIds = row.state === "ok" || row.scan_history_id === null ? null : storedIds(row.scan_message_ids);
  const scan = scanIds === null ? null : { historyId: row.scan_history_id!, messageIds: scanIds };
  const renewWatch = gmailWatchDue(config.gmailPush !== null, row, nowMs);
  // The requests beside the message reads: one listing; the position and one listing; or the history pages.
  const opening = recovery ? recoveryIds ? 0 : recovery.catch_up_started_at !== null ? GMAIL_SYNC_LIMITS.catchUpPagesPerCheck : 1 : row.state === "ok" ? 1 : scan ? 0 : 2;
  const allowance = await gmailSyncAllowance(db, { googleSubject: connection.google_subject, ownerUserId: row.owner_user_id }, nowMs);
  const deferral = gmailSyncDeferral(allowance, opening + 1);
  if (deferral) {
    await db.query(`UPDATE gmail_mailbox_sync_states SET retry_not_before=$2,quota_hold=$3,updated_at=$4 WHERE gmail_connection_id=$1`,
      [connectionId, iso(deferral.untilMs), deferral.hold, iso(nowMs)]);
    return { status: "waiting" };
  }
  const leaseId = randomUUID();
  await db.query(
    `UPDATE gmail_mailbox_sync_states SET lease_id=$2,lease_until=$3,last_attempt_at=$4,sync_requested_at=NULL,sync_requested_by=NULL,updated_at=$4 WHERE gmail_connection_id=$1`,
    [connectionId, leaseId, iso(nowMs + GMAIL_SYNC_LIMITS.leaseMs), iso(nowMs)]);
  // Each sync is one run of the mailbox and of every monitor it checks (ADR 0040 run records), started with the
  // configuration it checks and what asked for it; `settle` / `settleFailure` end them.
  const foundBy = row.sync_requested_at === null ? "scheduled" as const : row.sync_requested_by === "push" ? "push" as const : "event" as const;
  await recordSyncRunsStarted(db, { spaceId: row.space_id, connectionId, leaseId, foundBy, ruleIds: recovery ? [] : rules.map((rule) => rule.id) });
  return {
    leaseId, connectionId, spaceId: row.space_id, ownerUserId: row.owner_user_id, generation: connection.generation,
    googleSubject: connection.google_subject, state: row.state, historyId: row.history_id,
    recoveryAfterMs: ms(row.recovery_after), lastSuccessMs: ms(row.last_success_at),
    record: row.state === "ok" && row.record_history_id !== null && row.record_offset > 0 ? { historyId: row.record_history_id, offset: row.record_offset } : null,
    consumedRequestAt: row.sync_requested_at === null ? null : new Date(row.sync_requested_at).toISOString(),
    foundBy,
    scan, renewWatch,
    messageLimit: gmailMessageAllowance(allowance, recovery ? opening : (row.state === "ok" ? GMAIL_SYNC_LIMITS.historyPagesPerSync : opening) + (renewWatch ? 1 : 0)),
    nowMs, rules, automations, recoveryWaiting,
    applicationRecovery: recovery ? { automation: automationOf(recovery), afterMs: ms(recovery.mail_recovery_after)!, messageIds: recoveryIds, catchUp: recovery.catch_up_started_at !== null } : null,
  };
}

/** The per-send recheck: same locks (shared), and the lease and generation this sync claimed. */
async function recheck(db: Queryable, current: Claim): Promise<void> {
  const locked = await lockSync(db, current.connectionId, "SHARE");
  if (!locked || !locked.personActive) throw new GmailSyncError("gmail_authority_revoked");
  if (!locked.connection || locked.connection.status !== "active" || locked.connection.generation !== current.generation) throw new GmailSyncError("gmail_connection_changed");
  if (locked.row.lease_id !== current.leaseId) throw new GmailSyncError("gmail_sync_superseded");
  const recovery = current.applicationRecovery;
  if (recovery && !(await db.query(`SELECT 1 FROM gmail_digests d
    JOIN plugin_data_grants g ON g.id=d.grant_id AND g.status='active' AND g.connection_id=$1 AND g.connection_generation=$2
    WHERE d.id=$3 AND d.gmail_connection_id=$1 AND d.status='active' AND d.mail_recovery_after IS NOT NULL
      AND (d.proposal_id || '/' || d.covered_until::text)=$4`,
  [current.connectionId, current.generation, recovery.automation.id, recovery.automation.version])).rows.length) {
    throw new GmailSyncError("gmail_sync_superseded");
  }
}

interface Fetched {
  nextState: "ok" | "recovering" | "baseline";
  historyId: string | null;
  recoveryAfterMs: number | null;
  recoveryPartial: boolean | null;
  more: boolean;
  /** In-record progress to persist: the record after the cursor that this sync only partly checked. */
  record: { historyId: string; offset: number } | null;
  /** What an unfinished dated scan still has to read. */
  scan: Claim["scan"];
  matches: { ruleId: string; messageId: string }[];
  /** New inbox messages for the claimed application-update automations (ids and receipt times only). */
  mailItems: { digestId: string; messageId: string; receivedMs: number }[];
  /** `partial`: the scan's one page or its age bound left mail out; null when an earlier part already said so. */
  applicationRecovery?: { automation: ClaimedAutomation; partial: boolean | null; rest: string[] };
  /** Receipt time of the newest inbox message this sync read from the mailbox history. */
  latestArrivalMs: number | null;
}

/** What the `users.watch` step did, recorded apart from the sync result. */
type WatchResult =
  | { kind: "ok"; expiresAt: string }
  | { kind: "failed"; code: string; retryAt: string | null };

function transport(config: ServerConfig, scope: GmailPageScope, current: Claim) {
  const pageRun = gmailPageRunner(scope);
  let refusal: GmailSyncError | null = null;
  const run: TransactionRunner = async (work) => {
    try { return await pageRun(work); } catch (error) {
      if (error instanceof GmailSyncError) refusal ??= error;
      throw error;
    }
  };
  const keys = gmailQuotaGroups({ googleSubject: current.googleSubject, ownerUserId: current.ownerUserId });
  const syncKey = gmailSyncQuotaKey(current.googleSubject);
  const quotaGroups = [{ key: keys.account, windows: GMAIL_ACCOUNT_QUOTA }, { key: keys.owner, windows: GMAIL_OWNER_QUOTA }, { key: syncKey, windows: GMAIL_SYNC_QUOTA }];
  const tokenSnapshot = { connectionId: current.connectionId, ownerUserId: current.ownerUserId, spaceId: current.spaceId, generation: current.generation };
  const bearer = async () => {
    try { return await resolveGmailAccessToken(config, run, tokenSnapshot, scope.signal); } catch (error) {
      if (error instanceof GmailTokenError) {
        refusal ??= new GmailSyncError(error.code === "gmail_authority_revoked" ? "gmail_authority_revoked"
          : error.code === "gmail_reauth_required" ? "gmail_reauth_required"
          : error.code === "gmail_connection_changed" ? "gmail_connection_changed"
          : error.code === "gmail_not_configured" ? "gmail_not_configured"
          // The key that opens the stored credential is missing or another one, or Google refuses this instance's OAuth
          // client: not the mailbox, and not the owner's to fix.
          : error.code === "gmail_credential_unreadable" ? "gmail_credential_unreadable"
          : error.code === "gmail_oauth_client_rejected" ? "gmail_oauth_client_rejected" : "gmail_refresh_unavailable");
      }
      throw error;
    }
  };
  const authorize = async (signal?: AbortSignal) => {
    try { await withGmailReadTransaction(scope, (tx) => recheck(tx, current), signal ?? scope.signal); } catch (error) {
      refusal ??= error instanceof GmailSyncError ? error : new GmailSyncError("gmail_authority_busy");
      throw error;
    }
  };
  const broker: SourceRequestBroker = createSourceRequestBroker(run, {
    scopeId: `gmail-sync:${current.connectionId}`,
    quotaGroup: keys.account,
    quota: GMAIL_ACCOUNT_QUOTA,
    endpointQuotas: [{ key: keys.owner, windows: GMAIL_OWNER_QUOTA }, { key: syncKey, windows: GMAIL_SYNC_QUOTA }],
    authorize,
    ...gmailSyncRequestPolicy({ credentialHeaders: async () => ({ authorization: `Bearer ${await bearer()}` }), budget: createGmailSyncBudget() }),
  }, scope.signal, guardOverride);
  let sequence = 0;
  /** The scope's own deadline ended the step (not a client abort). */
  const timedOut = () => scope.signal.aborted && (scope.signal.reason as { name?: unknown } | undefined)?.name === "TimeoutError";
  const failure = (error: unknown): GmailSyncError => {
    if (refusal) return refusal;
    if (error instanceof SourceRequestError) {
      if (error.code === "source_quota_exhausted") return new GmailSyncError("gmail_quota_exhausted", error.retryAt);
      if (error.code === "source_timeout" || error.code === "source_cancelled") return new GmailSyncError("gmail_upstream_timeout");
    }
    if (error instanceof GmailReadError) return new GmailSyncError(error.code === "gmail_upstream_timeout" || error.code === "gmail_cancelled" ? "gmail_upstream_timeout" : "gmail_authority_busy");
    return new GmailSyncError("gmail_upstream_error");
  };
  return {
    // Keep a full physical-send deadline and time to persist the exact cursor.
    canContinue: () => scope.deadlineAt - Date.now() > GMAIL_SYNC_LIMITS.perSendDeadlineMs + 5_000,
    /** Of `ids` (in order), those not yet in automation `digestId`'s ledger: a daily catch-up check reads only these. */
    async unrecorded(digestId: string, ids: string[]): Promise<string[]> {
      if (!ids.length) return ids;
      return run(async (tx) => (await tx.query<{ id: string }>(
        `SELECT listed.id FROM unnest($2::varchar[]) WITH ORDINALITY AS listed(id,position)
          WHERE NOT EXISTS (SELECT 1 FROM gmail_digest_mail_items i WHERE i.digest_id=$1 AND i.google_message_id=listed.id)
          ORDER BY listed.position`, [digestId, ids])).rows.map((row) => row.id));
    },
    async get(url: string): Promise<{ kind: "ok"; json: Record<string, unknown> } | { kind: "not_found" }> {
      sequence += 1;
      let response;
      try { response = await broker({ sequence, method: "GET", url }); } catch (error) { throw failure(error); }
      if (response.status === 404) return { kind: "not_found" };
      if (response.status === 429 || response.status === 503) throw new GmailSyncError("gmail_rate_limited", response.retry_at);
      if (response.status !== 200) throw new GmailSyncError("gmail_upstream_error");
      try {
        const json = JSON.parse(Buffer.from(response.body_base64, "base64").toString("utf8")) as unknown;
        if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Error("shape");
        return { kind: "ok", json: json as Record<string, unknown> };
      } catch { throw new GmailSyncError("gmail_upstream_error"); }
    },
    /**
     * Renew the watch. Loss of authority (a refusal from the per-send recheck or
     * the token) is thrown, never turned into a watch result; anything else —
     * quota, Google refusing or failing, an uncertain send — is a watch result
     * the sync records on its own fields while the increment still settles.
     */
    async watch(topicName: string): Promise<WatchResult> {
      let outcome;
      try {
        outcome = await startGmailWatch({
          topicName, signal: scope.signal, bearer,
          admit: async () => {
            await authorize();
            const admitted = await admitSourceRequestGroups(run, quotaGroups, scope.signal);
            if (!admitted.allowed) throw new GmailSyncError("gmail_quota_exhausted", admitted.retryAt);
          },
        });
      } catch (error) {
        const known = refusal ?? (error instanceof GmailSyncError ? error : null);
        if (known && AUTHORITY_CODES.has(known.code)) throw known;
        if (timedOut()) return { kind: "failed", code: "gmail_watch_timeout", retryAt: null };
        return { kind: "failed", code: known?.code === "gmail_quota_exhausted" ? "gmail_watch_quota_exhausted" : "gmail_watch_not_sent", retryAt: known?.retryAt ?? null };
      }
      if (refusal && AUTHORITY_CODES.has(refusal.code)) throw refusal;
      switch (outcome.kind) {
        case "ok": return { kind: "ok", expiresAt: outcome.expiresAt };
        case "refused": return { kind: "failed", code: "gmail_watch_refused", retryAt: null };
        case "unavailable": {
          // Google's Retry-After, as the broker keeps it for GETs: the account and sync groups cool down
          // and the renewal waits at least that long.
          let retryAt: string | null = null;
          if (outcome.status === 429 || (outcome.status === 503 && outcome.retryAfter !== null)) {
            try { retryAt = await coolDownSourceRequests(run, quotaGroups.map((group) => group.key), outcome.retryAfter); } catch { retryAt = null; }
          }
          return { kind: "failed", code: "gmail_watch_unavailable", retryAt };
        }
        case "timeout": return { kind: "failed", code: "gmail_watch_timeout", retryAt: null };
        case "uncertain": return { kind: "failed", code: timedOut() ? "gmail_watch_timeout" : "gmail_watch_uncertain", retryAt: null };
        default: return { kind: "failed", code: timedOut() ? "gmail_watch_timeout" : "gmail_watch_not_sent", retryAt: null };
      }
    },
  };
}

function oldestActiveSince(current: Pick<Claim, "rules" | "automations">): number {
  let oldest = Infinity;
  for (const rule of current.rules) oldest = Math.min(oldest, rule.activeSinceMs);
  for (const automation of current.automations) oldest = Math.min(oldest, automation.activeSinceMs);
  return oldest;
}

async function fetchChanges(io: ReturnType<typeof transport>, current: Claim): Promise<Fetched> {
  const seen = new Set<string>();
  const matches: Fetched["matches"] = [];
  const mailItems: Fetched["mailItems"] = [];
  const recovery = current.applicationRecovery;
  const rules = recovery ? [] : current.rules;
  const automations = recovery ? [recovery.automation] : current.automations;
  let latestArrivalMs: number | null = null;
  const readMetadata = async (messageId: string) => {
    const response = await io.get(gmailMessageMetadataUrl(messageId));
    seen.add(messageId);
    if (response.kind === "not_found") return;
    const message = response.json;
    const labelIds = arrayValue(message.labelIds).filter((label): label is string => typeof label === "string");
    const receivedMs = typeof message.internalDate === "string" && /^[0-9]{1,16}$/.test(message.internalDate) ? Number(message.internalDate) : null;
    if (receivedMs !== null && labelIds.includes("INBOX")) latestArrivalMs = Math.max(latestArrivalMs ?? 0, receivedMs);
    const headers = objectValue(message.payload).headers;
    const header = { from: headerValue(headers, "From"), subject: headerValue(headers, "Subject"), labelIds };
    for (const rule of rules) {
      if (receivedMs !== null && receivedMs >= rule.activeSinceMs && gmailMonitorMatches(rule.criteria, header)) matches.push({ ruleId: rule.id, messageId });
    }
    if (receivedMs !== null && !labelIds.some((label) => GMAIL_AGENT_EXCLUDED_LABELS.has(label))) {
      const sent = labelIds.includes("SENT");
      for (const automation of automations) {
        const eligible = sent ? automation.sentFromMs !== null && receivedMs >= automation.sentFromMs : labelIds.includes("INBOX");
        if (eligible && receivedMs >= automation.activeSinceMs) mailItems.push({ digestId: automation.id, messageId, receivedMs });
      }
    }
  };
  /**
   * One dated listing, made once (`pending`: its rest from an earlier part) and read as far as the bound, time and quota
   * allow: one page, or for a daily catch-up check (`catchUpOf`: its automation) up to `catchUpPagesPerCheck` pages whose
   * messages already in that automation's ledger are not read again.
   */
  const scanRecentMail = async (wanted: number, pending: string[] | null, catchUpOf: string | null = null): Promise<{ partial: boolean | null; rest: string[] }> => {
    let ids = pending, partial: boolean | null = null;
    if (!ids) {
      const after = Math.max(wanted, current.nowMs - GMAIL_SYNC_LIMITS.recoveryMaxDays * 86_400_000);
      // Gmail's after: has second granularity. Per-rule receipt time and the
      // mail ledger absorb the overlap.
      const afterEpochSeconds = Math.floor(after / 1000) - 1;
      const listed: string[] = [];
      let token: string | null = null, pages = 0;
      for (;;) {
        const page = await io.get(catchUpOf ? gmailCatchUpListUrl({ afterEpochSeconds, pageToken: token }) : gmailRecoveryListUrl({ afterEpochSeconds }));
        if (page.kind === "not_found") throw new GmailSyncError("gmail_upstream_error");
        listed.push(...arrayValue(page.json.messages).map((message) => gmailId(objectValue(message).id)).filter((id): id is string => id !== null));
        pages += 1;
        token = typeof page.json.nextPageToken === "string" ? page.json.nextPageToken : null;
        if (!catchUpOf || token === null || pages >= GMAIL_SYNC_LIMITS.catchUpPagesPerCheck || !io.canContinue()) break;
      }
      ids = [...new Set(listed)];
      if (catchUpOf) ids = await io.unrecorded(catchUpOf, ids);
      partial = after > wanted || token !== null;
    }
    let read = 0;
    for (; read < ids.length; read += 1) {
      if (seen.size >= current.messageLimit || seen.size > 0 && !io.canContinue()) break;
      try { await readMetadata(ids[read]!); } catch (error) {
        if (!quotaEnded(error) || pending && read === 0) throw error;
        break;
      }
    }
    return { partial, rest: ids.slice(read) };
  };
  if (recovery) {
    const scan = await scanRecentMail(recovery.afterMs, recovery.messageIds, recovery.catchUp ? recovery.automation.id : null);
    return { nextState: current.state, historyId: current.historyId, recoveryAfterMs: current.recoveryAfterMs,
      recoveryPartial: null, more: true, record: current.record, scan: current.scan, matches, mailItems, latestArrivalMs: null,
      applicationRecovery: { automation: recovery.automation, ...scan } };
  }
  let fetched: Omit<Fetched, "matches" | "mailItems" | "latestArrivalMs">;
  if (current.state === "ok" && current.historyId) {
    let token: string | null = null;
    let pages = 0;
    let lastSafe = current.historyId;
    let more = false;
    let expired = false;
    let final: string = current.historyId;
    let record: Fetched["record"] = null;
    const progressed = () => seen.size > 0 || historyIdGreater(lastSafe, current.historyId!);
    for (;;) {
      let page: Awaited<ReturnType<typeof io.get>>;
      try { page = await io.get(gmailHistoryUrl({ startHistoryId: current.historyId, pageToken: token })); } catch (error) {
        if (!quotaEnded(error) || !progressed()) throw error;
        more = true; final = lastSafe; break;
      }
      if (page.kind === "not_found") { expired = true; break; }
      let stopped = false;
      for (const entry of arrayValue(page.json.history)) {
        const recordId = objectValue(entry).id;
        // A record's new mail in a stable order (sorted ids), so a partly checked record resumes where it stopped.
        const ids = [...new Set(arrayValue(objectValue(entry).messagesAdded).map((added) => gmailId(objectValue(objectValue(added).message).id)).filter((id): id is string => id !== null))].sort();
        const resume = isHistoryId(recordId) && current.record?.historyId === recordId ? Math.min(current.record.offset, ids.length) : 0;
        let position = resume;
        for (; position < ids.length; position += 1) {
          const id = ids[position]!;
          if (seen.has(id)) continue;
          if (seen.size >= current.messageLimit || seen.size > 0 && !io.canContinue()) break;
          try { await readMetadata(id); } catch (error) {
            if (!quotaEnded(error) || !progressed()) throw error;
            break;
          }
        }
        if (position < ids.length) {
          // The bound falls inside this record: the cursor stays before it and the record's progress is
          // persisted, so the follow-up checks the rest of it (the ledger absorbs any overlap on retry).
          if (isHistoryId(recordId) && position > 0) record = { historyId: recordId, offset: position };
          stopped = true;
          break;
        }
        if (isHistoryId(recordId) && historyIdGreater(recordId, lastSafe)) lastSafe = recordId;
      }
      if (stopped) { more = true; final = lastSafe; break; }
      pages += 1;
      token = typeof page.json.nextPageToken === "string" ? page.json.nextPageToken : null;
      if (!token) {
        const mailbox = page.json.historyId;
        final = isHistoryId(mailbox) && historyIdGreater(mailbox, lastSafe) ? mailbox : lastSafe;
        break;
      }
      if (pages >= GMAIL_SYNC_LIMITS.historyPagesPerSync || !io.canContinue()) { more = true; final = lastSafe; break; }
    }
    if (expired) {
      // Recovery starts at the last success (minus clock skew), never before the
      // oldest still-active monitor was accepted; the scan bound applies later.
      const oldest = oldestActiveSince(current);
      const from = Math.max(oldest, (current.lastSuccessMs ?? current.nowMs) - 10 * 60_000);
      return { nextState: "recovering", historyId: current.historyId, recoveryAfterMs: from, recoveryPartial: null, more: true, record: null, scan: null, matches: [], mailItems: [], latestArrivalMs: null };
    }
    fetched = { nextState: "ok", historyId: final, recoveryAfterMs: null, recoveryPartial: null, more, record, scan: null };
  } else {
    // Baseline or recovery: the position first, so mail arriving during the scan is history the next sync reads. A scan in
    // parts keeps the position its first part read.
    let position = current.scan?.historyId ?? null;
    if (position === null) {
      const profile = await io.get(gmailProfileUrl());
      if (profile.kind === "not_found" || !isHistoryId(profile.json.historyId)) throw new GmailSyncError("gmail_upstream_error");
      position = profile.json.historyId;
    }
    const wanted = current.state === "recovering" && current.recoveryAfterMs !== null ? current.recoveryAfterMs : oldestActiveSince(current);
    const { partial, rest } = await scanRecentMail(wanted, current.scan?.messageIds ?? null);
    fetched = rest.length ? {
      nextState: current.state, historyId: null, recoveryAfterMs: current.recoveryAfterMs, recoveryPartial: partial, more: true, record: null,
      scan: { historyId: position, messageIds: rest },
    } : {
      nextState: "ok",
      historyId: current.historyId && !historyIdGreater(position, current.historyId) ? current.historyId : position,
      recoveryAfterMs: null,
      recoveryPartial: partial,
      // The position of a scan in parts is that of its first part: what arrived since is checked at once.
      more: current.scan !== null,
      record: null, scan: null,
    };
  }
  // Only mail read from the history cursor was new since the last check; a dated scan also returns older mail.
  return { ...fetched, matches, mailItems, latestArrivalMs: current.state === "ok" ? latestArrivalMs : null };
}

/**
 * Settle the increment. When a watch call follows (`renewWatch`: due at the
 * claim, or because this sync found mail whose push never came), this sync's
 * lease is kept, refreshed, so the call's per-send recheck still holds and its
 * outcome is settled under the same lease; the increment itself is committed
 * now and never waits for it.
 */
async function settle(config: ServerConfig, db: Queryable, current: Claim, fetchedResult: Fetched): Promise<{ outcome: GmailSyncOutcome; renewWatch: boolean }> {
  let fetched = fetchedResult;
  const locked = await lockSync(db, current.connectionId, "UPDATE");
  if (!locked || locked.row.lease_id !== current.leaseId) {
    // Its lease went meanwhile (a reconnect, or a later claim after it ran out): its runs end unanswered here.
    await recordSyncRunsFinished(db, current, { matchedBy: new Map(), wroteMail: false, failure: null, abandoned: true });
    return { outcome: { status: "superseded" }, renewWatch: false };
  }
  const nowMs = ms(locked.row.now)!;
  // Lost authority is a failure of this sync (recorded by `settleFailure` with its code), never a settle.
  if (!locked.personActive) throw new GmailSyncError("gmail_authority_revoked");
  if (!locked.connection || locked.connection.status !== "active" || locked.connection.generation !== current.generation) throw new GmailSyncError("gmail_connection_changed");
  const versionOf = new Map(current.rules.map((rule) => [rule.id, rule.version]));
  const matchedBy = new Map<string, number>();
  let newMatches = 0;
  if (fetched.matches.length) {
    // Only a monitor still active *in the version this sync checked* counts: one paused and resumed
    // meanwhile has a new `active_since`, and this batch may hold mail from its paused period.
    // The ledger makes every message remind once per monitor.
    const inserted = (await db.query<{ rule_id: string; n: number }>(
      `WITH m AS (
         SELECT * FROM unnest($1::varchar[],$2::varchar[],$5::text[]) AS m(rule_id,message_id,version)
       ), ins AS (
         INSERT INTO gmail_monitor_matches (rule_id,google_message_id,space_id,owner_user_id,matched_at)
         SELECT r.id,m.message_id,r.space_id,r.owner_user_id,$4::timestamptz
           FROM m JOIN gmail_monitor_rules r ON r.id=m.rule_id AND r.gmail_connection_id=$3 AND r.status='active'
                AND r.active_since=m.version::timestamptz
         ON CONFLICT DO NOTHING RETURNING rule_id
       ) SELECT rule_id,count(*)::int AS n FROM ins GROUP BY rule_id ORDER BY rule_id`,
      [fetched.matches.map((m) => m.ruleId), fetched.matches.map((m) => m.messageId), current.connectionId, locked.row.now,
        fetched.matches.map((m) => versionOf.get(m.ruleId)!)])).rows;
    const alerts = new OperationalAlertService(db);
    for (const row of inserted) {
      newMatches += row.n;
      matchedBy.set(row.rule_id, row.n);
      await db.query(`UPDATE gmail_monitor_rules SET match_count=match_count+$2,last_matched_at=$3,updated_at=$3 WHERE id=$1`, [row.rule_id, row.n, iso(nowMs)]);
      // One private, content-free pointer per monitor: no subject, sender, Project or count in the title.
      await alerts.emit({
        kind: "gmail_monitor_matches", spaceId: current.spaceId, userId: current.ownerUserId, projectId: null,
        title: "New mail matched your Gmail monitor", message: "Open the Gmail connector to review the matches.",
        dedupeKey: `gmail_monitor:${row.rule_id}`,
        payload: { pointer_type: "gmail_monitor_matches", monitor_id: row.rule_id, connection_id: current.connectionId, new_matches: row.n },
      });
    }
  }
  const automationVersion = new Map(current.automations.map((automation) => [automation.id, automation.version]));
  let recordedMail = 0;
  if (fetched.mailItems.length) {
    // Only an automation still active in the version this sync checked records mail: one resumed or
    // reconfirmed meanwhile has a new `covered_until`. The primary key records each message once.
    const inserted = (await db.query<{ n: number }>(
      `WITH m AS (
         SELECT * FROM unnest($1::varchar[],$2::varchar[],$3::timestamptz[],$4::text[]) AS m(digest_id,message_id,received_at,version)
       ), ins AS (
         INSERT INTO gmail_digest_mail_items (digest_id,google_message_id,space_id,owner_user_id,received_at,recorded_at,status,attempts,updated_at,found_by)
         SELECT d.id,m.message_id,d.space_id,d.owner_user_id,m.received_at,$6::timestamptz,'pending',0,$6::timestamptz,
                CASE WHEN d.id=$9 THEN (CASE WHEN d.catch_up_started_at IS NOT NULL THEN COALESCE(d.catch_up_trigger,'catch_up') ELSE 'catch_up' END) ELSE $8 END
           FROM m JOIN gmail_digests d ON d.id=m.digest_id AND d.gmail_connection_id=$5 AND d.kind='application' AND d.status='active'
                AND d.waiting_on IS NULL
                AND (d.proposal_id || '/' || d.covered_until::text)=m.version
           JOIN plugin_data_grants g ON g.id=d.grant_id AND g.status='active' AND g.connection_id=$5 AND g.connection_generation=$7
         ON CONFLICT DO NOTHING RETURNING 1
       ) SELECT count(*)::int AS n FROM ins`,
      [fetched.mailItems.map((item) => item.digestId), fetched.mailItems.map((item) => item.messageId),
        fetched.mailItems.map((item) => iso(item.receivedMs)), fetched.mailItems.map((item) => automationVersion.get(item.digestId)!),
        current.connectionId, locked.row.now, current.generation, current.foundBy, fetched.applicationRecovery?.automation.id ?? null])).rows[0];
    newMatches += inserted?.n ?? 0;
    recordedMail = inserted?.n ?? 0;
  }
  if (fetched.applicationRecovery) {
    const { automation, partial, rest } = fetched.applicationRecovery;
    const before = (await db.query<{ catch_up_started_at: string | null; catch_up_trigger: string | null }>(
      `SELECT catch_up_started_at::text,catch_up_trigger FROM gmail_digests WHERE id=$1 FOR UPDATE`, [automation.id])).rows[0];
    // A daily catch-up check keeps its own count and bound (`catch_up_*`); once done its window's end is where the next starts.
    // A check asked for by hand stays requested until it finished (`run_requested_at` = its start): then it is answered.
    const completed = (await db.query<{ found: number }>(`UPDATE gmail_digests d SET mail_recovery_after=CASE WHEN $7::jsonb IS NULL THEN NULL ELSE d.mail_recovery_after END,
        run_requested_at=CASE WHEN $7::jsonb IS NULL AND d.catch_up_started_at IS NOT NULL AND d.run_requested_at=d.catch_up_started_at THEN NULL ELSE d.run_requested_at END,
        mail_recovery_message_ids=$7::jsonb,
        mail_recovery_partial=CASE WHEN d.catch_up_started_at IS NULL THEN d.mail_recovery_partial OR $3 ELSE d.mail_recovery_partial END,
        catch_up_partial=CASE WHEN d.catch_up_started_at IS NULL THEN d.catch_up_partial ELSE d.catch_up_partial OR $3 END,
        catch_up_last_found=CASE WHEN d.catch_up_started_at IS NULL THEN d.catch_up_last_found ELSE d.catch_up_last_found+$8 END,
        catch_up_checked_until=CASE WHEN d.catch_up_started_at IS NOT NULL AND $7::jsonb IS NULL THEN d.catch_up_started_at ELSE d.catch_up_checked_until END,
        catch_up_last_at=CASE WHEN d.catch_up_started_at IS NOT NULL AND $7::jsonb IS NULL THEN $4::timestamptz ELSE d.catch_up_last_at END,
        catch_up_started_at=CASE WHEN $7::jsonb IS NULL THEN NULL ELSE d.catch_up_started_at END,updated_at=$4
      WHERE d.id=$1 AND d.status='active' AND d.mail_recovery_after IS NOT NULL
        AND (d.proposal_id || '/' || d.covered_until::text)=$2
        AND EXISTS (SELECT 1 FROM plugin_data_grants g WHERE g.id=d.grant_id AND g.status='active'
          AND g.connection_id=$5 AND g.connection_generation=$6)
      RETURNING d.catch_up_last_found AS found`,
    [automation.id, automation.version, partial === true, locked.row.now, current.connectionId, current.generation, rest.length ? JSON.stringify(rest) : null, recordedMail])).rows[0];
    // The check's own run (started with its real trigger, `gmailApplicationCatchUp.ts`) ends here, keyed by its start: found
    // nothing is a real no match; mail it found is not yet a write — the rounds that record it say what they wrote.
    if (completed && !rest.length && before?.catch_up_started_at) {
      const { workRunFinished } = await import("../../access/workRuns.js");
      await workRunFinished(db, { spaceId: current.spaceId, category: "gmail_application_update", itemId: automation.id,
        trigger: before.catch_up_trigger === "manual" ? "manual" : "catch_up", runKey: catchUpRunKey(automation.id, before.catch_up_started_at),
        outcome: completed.found === 0 ? "no_match" : "unverified" }, projectRuleWorkSubject);
    }
    // A dated scan restores only this rule. Keep the mailbox's history and
    // in-record progress for every other rule, then request the regular sync.
    // Recovery is followed by a regular sync, which also calls the watch if due.
    const next = await nextCheck(config, db, current, { evidence: locked.row, more: true, nowMs });
    await db.query(`UPDATE gmail_mailbox_sync_states SET sync_requested_at=$2,lease_id=NULL,lease_until=NULL,
      retry_not_before=$3,quota_hold=$4,failure_count=0,updated_at=$2 WHERE gmail_connection_id=$1`,
    [current.connectionId, locked.row.now, isoOrNull(next.floorMs), next.hold]);
    await recordSyncRunsFinished(db, current, { matchedBy, wroteMail: newMatches > 0 || recordedMail > 0, failure: null });
    return { outcome: { status: "synced", newMatches, more: true, ...(rest.length ? {} : { applicationRecoveryCompleted: true as const }) }, renewWatch: false };
  }
  const stored = locked.row.history_id;
  const storedRecord = locked.row.record_history_id !== null && locked.row.record_offset > 0
    ? { historyId: locked.row.record_history_id, offset: locked.row.record_offset } : null;
  // A monitor accepted, or paused and resumed (same id, new `active_since`), while this sync ran was
  // not checked in that version: keep the cursor and record progress (and a restarted baseline) so the
  // follow-up reads the same range with every monitor as it is now; the ledger keeps the monitors this
  // sync did check from reminding twice.
  // Only rules the work decision admits now count (as at the claim): a refused one never makes every sync read again.
  const unseen = (await admittedRules(db, current.spaceId, "gmail_monitor", (await db.query<{ id: string; version: string }>(
    `SELECT id,active_since::text AS version FROM gmail_monitor_rules WHERE gmail_connection_id=$1 AND status='active'`,
    [current.connectionId])).rows)).some((row) => versionOf.get(row.id) !== row.version)
    || (await admittedRules(db, current.spaceId, "gmail_application_update", (await db.query<{ id: string; version: string }>(
      `SELECT d.id,d.proposal_id || '/' || d.covered_until::text AS version FROM gmail_digests d JOIN plugin_data_grants g ON g.id=d.grant_id AND g.status='active' AND g.connection_generation=$2
        WHERE d.gmail_connection_id=$1 AND d.kind='application' AND d.status='active'
          AND (d.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id=d.project_id AND p.space_id=d.space_id AND p.status='active' AND p.deleted_at IS NULL))`,
      [current.connectionId,current.generation])).rows)).some((row) => automationVersion.get(row.id) !== row.version);
  const restarted = locked.row.state === "baseline" && current.state !== "baseline";
  if (unseen || restarted) {
    // The row keeps the state it had; a range is read again rather than skipped.
    const keep = locked.row.state;
    fetched = { ...fetched, historyId: null, nextState: keep === "ok" ? "ok" : keep === "recovering" ? "recovering" : "baseline",
      recoveryAfterMs: keep === "recovering" ? ms(locked.row.recovery_after) : null, recoveryPartial: null, more: true,
      record: keep === "ok" ? storedRecord : null,
      scan: keep !== "ok" && locked.row.scan_history_id !== null ? { historyId: locked.row.scan_history_id, messageIds: storedIds(locked.row.scan_message_ids) ?? [] } : null };
  }
  const history = fetched.historyId && (!stored || historyIdGreater(fetched.historyId, stored)) ? fetched.historyId : stored;
  // In-record progress belongs to the cursor it was read from; a cursor that moved past it drops it.
  const record = fetched.nextState === "ok" && fetched.record && history && historyIdGreater(fetched.record.historyId, history) ? fetched.record : null;
  // New mail this check found minutes after it arrived, with no push published since: delivery is unproven until a push
  // comes. Gmail's receipt time and the publish time are both Google's. Where this server's clock is needed, the receipt
  // time is moved onto it by what the last push took to arrive, which includes any difference between the two clocks.
  const lastPush = ms(locked.row.last_push_at), published = ms(locked.row.last_push_published_at), watchedAt = ms(locked.row.watch_checked_at);
  const arrival = fetched.latestArrivalMs;
  const arrivedAt = arrival === null || lastPush === null || published === null || published >= arrival ? null : arrival + (lastPush - published);
  const pushMissed = arrivedAt !== null && watchedAt !== null && arrivedAt > watchedAt && current.nowMs - arrivedAt >= GMAIL_SYNC_LIMITS.pushMissedAfterMs
    && gmailPushState(config.gmailPush !== null, locked.row, nowMs) === "confirmed";
  const evidence: SyncRow = pushMissed ? { ...locked.row, push_unconfirmed_since: iso(nowMs - GMAIL_SYNC_LIMITS.pushGraceMs) } : locked.row;
  const renewWatch = current.renewWatch || gmailWatchDue(config.gmailPush !== null, evidence, nowMs);
  // A recovery in parts that waited for this check is asked for again.
  const more = fetched.more || current.recoveryWaiting;
  const next = await nextCheck(config, db, current, { evidence, more, nowMs });
  const caughtUp = fetched.nextState === "ok" && !fetched.more;
  await db.query(
    `UPDATE gmail_mailbox_sync_states
        SET history_id=$2,state=$3::varchar,recovery_after=$4,recovery_partial=COALESCE($5,recovery_partial),
            lease_id=CASE WHEN $12 THEN lease_id ELSE NULL END,
            lease_until=CASE WHEN $12 THEN $13::timestamptz ELSE NULL END,
            retry_not_before=$14,quota_hold=$16,push_unconfirmed_since=$15,scan_history_id=$17,scan_message_ids=$18::jsonb,
            last_success_at=CASE WHEN $6 THEN $7::timestamptz ELSE last_success_at END,
            failure_count=0,last_error_code=CASE WHEN $3::varchar='recovering' THEN 'gmail_history_expired' ELSE NULL END,
            sync_requested_at=CASE WHEN $8 THEN $7::timestamptz ELSE sync_requested_at END,
            next_poll_at=$9,record_history_id=$10,record_offset=$11,
            updated_at=$7
      WHERE gmail_connection_id=$1`,
    [current.connectionId, history, fetched.nextState, fetched.recoveryAfterMs === null ? null : iso(fetched.recoveryAfterMs),
      fetched.recoveryPartial, caughtUp, iso(nowMs), more, iso(next.nextPollMs),
      record?.historyId ?? null, record?.offset ?? 0, renewWatch, iso(nowMs + GMAIL_SYNC_LIMITS.leaseMs),
      isoOrNull(next.floorMs), isoOrNull(ms(evidence.push_unconfirmed_since)), next.hold,
      fetched.scan?.historyId ?? null, fetched.scan ? JSON.stringify(fetched.scan.messageIds) : null]);
  // Google answered with this authorization and this instance could use it: temporary faults ended by themselves.
  await resolveSelfHealedGmailFaults(db, [current.connectionId], { refreshed: false });
  await recordSyncRunsFinished(db, current, { matchedBy, wroteMail: newMatches > 0 || recordedMail > 0, failure: null });
  return { outcome: { status: "synced", newMatches, more }, renewWatch };
}

/**
 * The renewal's outcome, on the watch fields only, under the lease the
 * increment's settle kept (then released). Runs in its own bounded
 * transaction, so a renewal that used up its deadline is still recorded
 * (`gmail_watch_timeout`). A lease lost meanwhile (reconnect, a later sync)
 * records nothing; the next sync renews again.
 *
 * A failed renewal alone never delays the increments: it waits on its own
 * `watch_retry_at`. A wait Google asked for (its Retry-After on a 429 or 503)
 * cools the whole account down, so it also becomes the floor of the next sync,
 * which would otherwise only run into it.
 */
async function settleWatch(config: ServerConfig, db: Queryable, current: Claim, watch: WatchResult): Promise<void> {
  const locked = await lockSync(db, current.connectionId, "UPDATE");
  if (!locked || locked.row.lease_id !== current.leaseId) return;
  const nowMs = ms(locked.row.now)!;
  const failures = watch.kind === "ok" ? 0 : locked.row.watch_failure_count + 1;
  const error = watch.kind === "ok" ? null : watch.code;
  const retry = watch.kind === "ok" ? null
    : iso(Math.max(watch.retryAt ? Date.parse(watch.retryAt) || 0 : 0, nowMs + backoffMs(locked.row.watch_failure_count)));
  const expires = watch.kind === "ok" ? watch.expiresAt : locked.row.watch_expires_at === null ? null : new Date(locked.row.watch_expires_at).toISOString();
  // Google pushes at once after a successful watch: until a push received since this sync began, delivery is unproven.
  const received = ms(locked.row.last_push_at), since = ms(locked.row.push_unconfirmed_since);
  const answered = received !== null && received >= current.nowMs;
  const unconfirmed = watch.kind !== "ok" ? since : answered ? null : since ?? current.nowMs;
  // An earlier push before the first watch since a reconnect or restart answered the former one.
  const lastPush = watch.kind === "ok" && !answered && locked.row.watch_checked_at === null ? null : received;
  const next = await nextCheck(config, db, current, { more: locked.row.sync_requested_at !== null, nowMs,
    evidence: { watch_expires_at: expires, watch_checked_at: iso(nowMs), watch_error_code: error, push_unconfirmed_since: isoOrNull(unconfirmed), last_push_at: isoOrNull(lastPush) } });
  const settled = ms(locked.row.retry_not_before);
  const [floor, hold] = next.floorMs !== null && next.floorMs > (settled ?? 0) ? [next.floorMs, next.hold] : [settled, locked.row.quota_hold];
  await db.query(
    `UPDATE gmail_mailbox_sync_states
        SET lease_id=NULL,lease_until=NULL,watch_expires_at=$2,watch_checked_at=$3,watch_error_code=$4,watch_retry_at=$5,
            watch_failure_count=$6,next_poll_at=$7,push_unconfirmed_since=$9,last_push_at=$10,retry_not_before=$11,quota_hold=$12,updated_at=$3
      WHERE gmail_connection_id=$1 AND lease_id=$8`,
    [current.connectionId, expires, iso(nowMs), error, retry, failures, iso(Math.max(next.nextPollMs, floor ?? 0)), current.leaseId, isoOrNull(unconfirmed),
      isoOrNull(lastPush), isoOrNull(floor), hold]);
}

/**
 * A failed sync keeps the cursor and its record progress, sets the durable
 * retry floor (backoff, or Google's / the quota's retry time if later) that
 * every wake-up honours, and puts back the request mark its claim consumed.
 * A quota used up by others meanwhile is the same wait as at the claim, not a
 * failure.
 */
async function settleFailure(db: Queryable, current: Claim, error: GmailSyncError): Promise<void> {
  const row = (await db.query<{ failure_count: number; now: string | Date }>(
    `SELECT failure_count,clock_timestamp() AS now FROM gmail_mailbox_sync_states WHERE gmail_connection_id=$1 AND lease_id=$2 FOR UPDATE`,
    [current.connectionId, current.leaseId])).rows[0];
  // Its lease is gone already (a reconnect clears it, a later claim takes it over): nothing of the mailbox is this
  // sync's to change, but its own runs still end unanswered, never left running.
  if (!row) {
    await recordSyncRunsFinished(db, current, { matchedBy: new Map(), wroteMail: false, failure: null, abandoned: true });
    return;
  }
  // A reconnect (new generation) supersedes this sync: its failure describes the old authority and
  // must not put the reconnected connection behind a stale code or retry floor. Only the lease goes.
  const generation = (await db.query<{ generation: number }>(`SELECT generation FROM gmail_connections WHERE id=$1`, [current.connectionId])).rows[0]?.generation;
  if (error.code === "gmail_sync_superseded" || (generation !== undefined && generation !== current.generation)) {
    await db.query(`UPDATE gmail_mailbox_sync_states SET lease_id=NULL,lease_until=NULL,
      sync_requested_at=COALESCE(sync_requested_at,clock_timestamp()),sync_requested_by=COALESCE(sync_requested_by,$3),updated_at=clock_timestamp() WHERE gmail_connection_id=$1 AND lease_id=$2`,
      [current.connectionId, current.leaseId, current.foundBy === "push" ? "push" : "monitor"]);
    // Its runs end without an answer (never left running, never a failure of the reconnected mailbox).
    await recordSyncRunsFinished(db, current, { matchedBy: new Map(), wroteMail: false, failure: null, abandoned: true });
    return;
  }
  const nowMs = ms(row.now)!;
  if (quotaEnded(error)) {
    const wait = gmailSyncDeferral(await gmailSyncAllowance(db, current, nowMs), 2);
    await db.query(
      `UPDATE gmail_mailbox_sync_states SET lease_id=NULL,lease_until=NULL,retry_not_before=$2,quota_hold=$3,
              sync_requested_at=COALESCE(sync_requested_at,$4::timestamptz),updated_at=$4 WHERE gmail_connection_id=$1 AND lease_id=$5`,
      [current.connectionId, iso(Math.max(wait?.untilMs ?? 0, error.retryAt ? Date.parse(error.retryAt) || 0 : 0, nowMs + 1_000)), wait?.hold ?? null, iso(nowMs), current.leaseId]);
    // A wait on the quota, not a failure: its runs end unanswered; the retry is a run of its own.
    await recordSyncRunsFinished(db, current, { matchedBy: new Map(), wroteMail: false, failure: null, abandoned: true });
    return;
  }
  const retry = error.retryAt ? Math.max(Date.parse(error.retryAt) || 0, nowMs + 60_000) : nowMs + backoffMs(row.failure_count);
  await db.query(
    `UPDATE gmail_mailbox_sync_states SET lease_id=NULL,lease_until=NULL,failure_count=failure_count+1,last_error_code=$2,
            next_poll_at=$3,retry_not_before=$3,quota_hold=NULL,sync_requested_at=COALESCE(sync_requested_at,$6::timestamptz),updated_at=$4
      WHERE gmail_connection_id=$1 AND lease_id=$5`,
    [current.connectionId, /^gmail_[a-z_]{1,58}$/.test(error.code) ? error.code : "gmail_upstream_error", iso(retry), iso(nowMs), current.leaseId, current.consumedRequestAt]);
  // This sync's runs end as failed (the monitors' with it); routing of the mailbox's fault starts at the third in a row.
  await recordSyncRunsFinished(db, current, { matchedBy: new Map(), wroteMail: false, failure: /^gmail_[a-z_]{1,58}$/.test(error.code) ? error.code : "gmail_upstream_error",
    routeMailbox: row.failure_count + 1 >= 3 });
  // The mailbox's failure state (ADR 0040 `access/workRuns.ts`): from the third failure in a row, so a single
  // transient error routes nobody; timed from that failure, cleared by the next good sync.
  if (row.failure_count + 1 >= 3) {
    const { recordWorkFailure } = await import("../../access/workRuns.js");
    await recordWorkFailure(db, { spaceId: current.spaceId, category: "gmail_mailbox", itemId: current.connectionId,
      code: /^gmail_[a-z_]{1,58}$/.test(error.code) ? error.code : "gmail_upstream_error" });
  }
}

/**
 * A sync whose lease ran out without settling (its process stopped, its settlement failed) never stays running: every
 * claim that finds its lease gone — one that starts a new sync (`keepLeaseId`), and one that parks the mailbox (inactive,
 * revoked, nothing to check), clearing that lease so its late settlement is superseded — ends the earlier syncs' runs
 * unanswered. A quota deferral keeps the lease and closes nothing.
 */
async function closeLostSyncRuns(db: Queryable, input: { spaceId: string; connectionId: string; keepLeaseId: string | null }): Promise<void> {
  const { recordSafely } = await import("../../access/workRuns.js");
  await recordSafely(db, async () => {
    await db.query(`UPDATE work_run_records r SET stage='finished',outcome='unverified',finished_at=clock_timestamp()
      WHERE r.space_id=$1 AND r.stage='started' AND r.run_key LIKE 'gmail_sync:%' AND r.run_key IS DISTINCT FROM $2
        AND ((r.category='gmail_mailbox' AND r.item_id=$3)
          OR (r.category='gmail_monitor' AND r.item_id IN (SELECT id FROM gmail_monitor_rules WHERE gmail_connection_id=$3)))`,
    [input.spaceId, input.keepLeaseId === null ? null : `gmail_sync:${input.keepLeaseId}`, input.connectionId]);
  });
}

/** The sync's run records start: the mailbox's and each monitor's it checks (none for a recovery scan). */
async function recordSyncRunsStarted(db: Queryable, input: { spaceId: string; connectionId: string; leaseId: string; foundBy: Claim["foundBy"]; ruleIds: string[] }): Promise<void> {
  const { workRunStarted } = await import("../../access/workRuns.js");
  await closeLostSyncRuns(db, { spaceId: input.spaceId, connectionId: input.connectionId, keepLeaseId: input.leaseId });
  await workRunStarted(db, { spaceId: input.spaceId, category: "gmail_mailbox", itemId: input.connectionId, trigger: input.foundBy, runKey: `gmail_sync:${input.leaseId}` });
  for (const id of input.ruleIds) await workRunStarted(db, { spaceId: input.spaceId, category: "gmail_monitor", itemId: id, trigger: input.foundBy, runKey: `gmail_sync:${input.leaseId}` });
}

/**
 * The sync's runs end: a monitor wrote when it recorded new matches, checked with none otherwise; the mailbox wrote when it
 * recorded mail for any rule. A failed sync fails them; the mailbox's failure routing still starts at the third failure in a
 * row (a single transient error routes nobody), so its failed record is written without opening the failure before that.
 */
async function recordSyncRunsFinished(db: Queryable, current: Claim, result: { matchedBy: Map<string, number>; wroteMail: boolean; failure: string | null; routeMailbox?: boolean; abandoned?: boolean }): Promise<void> {
  const { recordSafely, workRunFinished } = await import("../../access/workRuns.js");
  await recordSafely(db, async () => {
    const runKey = `gmail_sync:${current.leaseId}`;
    const base = { spaceId: current.spaceId, trigger: current.foundBy, runKey };
    // Given up without an answer (superseded by a reconnect, or waiting on the quota): ended, proving nothing either way.
    if (result.abandoned) {
      await db.query(`UPDATE work_run_records SET stage='finished',outcome='unverified',finished_at=clock_timestamp()
        WHERE space_id=$1 AND run_key=$2 AND stage='started' AND category IN ('gmail_mailbox','gmail_monitor')`, [current.spaceId, runKey]);
      return;
    }
    if (result.failure === null) {
      await workRunFinished(db, { ...base, category: "gmail_mailbox", itemId: current.connectionId, outcome: result.wroteMail ? "wrote" : "no_match" });
      for (const rule of current.applicationRecovery ? [] : current.rules)
        await workRunFinished(db, { ...base, category: "gmail_monitor", itemId: rule.id, outcome: (result.matchedBy.get(rule.id) ?? 0) > 0 ? "wrote" : "no_match" });
      return;
    }
    await db.query(`UPDATE work_run_records SET stage='finished',outcome='failed',failure_code=$3,finished_at=clock_timestamp()
      WHERE space_id=$1 AND run_key=$2 AND stage='started' AND category IN ('gmail_mailbox','gmail_monitor')`, [current.spaceId, runKey, result.failure.slice(0, 128)]);
  });
}

/** One sync of one connection. Never throws for Google or authority failures: they are recorded on the row. */
export async function syncGmailMailbox(config: ServerConfig, pool: Pool, connectionId: string, signal: AbortSignal = new AbortController().signal): Promise<GmailSyncOutcome> {
  const scope = gmailPageScope(config, pool, signal);
  let claimed: Awaited<ReturnType<typeof claim>>;
  try {
    claimed = await withGmailReadTransaction(scope, (tx) => claim(config, tx, connectionId));
  } catch {
    return { status: "failed", code: "gmail_authority_busy" };
  }
  if (!("leaseId" in claimed)) return claimed;
  const current = claimed;
  const fresh = () => gmailPageScope(config, pool, new AbortController().signal);
  const fail = async (error: unknown): Promise<GmailSyncOutcome> => {
    const known = error instanceof GmailSyncError ? error : new GmailSyncError("gmail_upstream_error");
    try { await withGmailReadTransaction(fresh(), (tx) => settleFailure(tx, current, known)); } catch { /* the lease expires */ }
    if (known.code === "gmail_sync_superseded") return { status: "superseded" };
    if (quotaEnded(known)) return { status: "waiting" };
    return { status: "failed", code: known.code };
  };
  let outcome: GmailSyncOutcome, renewWatch: boolean;
  try {
    const fetched = await fetchChanges(transport(config, scope, current), current);
    // The increment is committed first; a renewal that follows never delays or undoes it.
    ({ outcome, renewWatch } = await withGmailReadTransaction(scope, (tx) => settle(config, tx, current, fetched)));
  } catch (error) {
    return fail(error);
  }
  if (outcome.status === "synced") {
    // Only a failure this sync postdates: one recorded after it was claimed (a later sync's) stays.
    const { clearWorkFailure } = await import("../../access/workRuns.js");
    await clearWorkFailure(pool, current.spaceId, "gmail_mailbox", current.connectionId, { startedAt: new Date(current.nowMs) });
  }
  if (!renewWatch || !config.gmailPush || outcome.status !== "synced") return outcome;
  // The renewal has its own deadline (not what the increment left over) and its own settlement.
  let watch: WatchResult;
  try {
    watch = await transport(config, gmailPageScope(config, pool, signal), current).watch(config.gmailPush.topicName);
  } catch (error) {
    // Lost authority in the renewal's recheck: recorded as this sync's failure (the increment stays committed).
    return fail(error);
  }
  try { await withGmailReadTransaction(fresh(), (tx) => settleWatch(config, tx, current, watch)); } catch { /* the lease expires; the next sync renews */ }
  return outcome;
}
